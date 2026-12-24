import { ScramjetClient } from "@client/index";
import { isOwnAsset } from "@client/nativeerror";
import { rewriteBlob } from "@rewriters/url";
import { Reflect_apply, String, String_startsWith } from "@/shared/snapshot";
import { Arguments, Constructor, Returns, Type } from "@client/webidl";

export default function (client: ScramjetClient, self: Self) {
	const proxyBlobPrefix = "blob:" + client.context.prefix.origin + "/";

	const visibleName = (name: string): string => {
		if (String_startsWith(name, client.context.prefix.href)) {
			return client.unrewriteUrl(name);
		}
		if (String_startsWith(name, proxyBlobPrefix)) {
			try {
				return rewriteBlob(name, client.context, client.meta);
			} catch {
				return name;
			}
		}
		return name;
	};

	const nativeName = (entry: PerformanceEntry): string =>
		String(new client.native.PerformanceEntry(entry).name);

	/**
	 * `toJSON` builds its object from the entry's internal fields rather than
	 * from the `name` getter, so the URL in it is the rewritten one and has to
	 * be corrected separately.
	 */
	const withVisibleName = <T>(json: T): T => {
		const named = json as {
			name?: unknown;
			url?: unknown;
			sourceURL?: unknown;
		};
		if (typeof named.name === "string") named.name = visibleName(named.name);
		if (typeof named.url === "string") named.url = visibleName(named.url);
		if (typeof named.sourceURL === "string") {
			named.sourceURL = visibleName(named.sourceURL);
		}

		return json;
	};

	/**
	 * Scramjet's own script files are hidden from resource timing.
	 *
	 * From *resource* timing only. The filter used to apply to every entry type,
	 * so a page that called `performance.mark("inject.js")` could never see its
	 * own mark - the name matched a masked filename and the entry vanished.
	 *
	 * Matching runs on the raw proxy-space URL so proxied site resources under
	 * `prefix` never false-match an embedder filename, while `virtualWasmPath`
	 * mounted directly at `prefix + name` and `?v=...` cache-busted assets are
	 * still caught.
	 */
	const isMasked = (entry: PerformanceEntry): boolean => {
		if (!client.box.instanceof(entry, "PerformanceResourceTiming")) {
			return false;
		}

		const raw = nativeName(entry);
		if (client.box.relayedPerformanceUrls.has(raw)) {
			return true;
		}

		return isOwnAsset(raw, client.config.maskedfiles, client.context.prefix);
	};

	const visible = (entries: PerformanceEntry[]): PerformanceEntry[] => {
		const out: PerformanceEntry[] = [];
		for (let i = 0; i < entries.length; i++) {
			if (!isMasked(entries[i])) out[out.length] = entries[i];
		}

		return out;
	};

	/**
	 * Entries are keyed by the *rewritten* URL, so a real URL from the page
	 * never matched and this returned nothing. Filtering on the name the page
	 * would see is exact for both a URL and a user mark - rewriting the
	 * argument instead would be wrong for the latter.
	 */
	const byName = (
		candidates: PerformanceEntry[],
		name: string,
	): PerformanceEntry[] => {
		const out: PerformanceEntry[] = [];
		for (let i = 0; i < candidates.length; i++) {
			const entry = candidates[i];
			if (isMasked(entry)) continue;
			if (visibleName(nativeName(entry)) === name) out[out.length] = entry;
		}

		return out;
	};

	// https://w3c.github.io/performance-timeline/#the-performanceentry-interface
	client.Intercept(
		class extends PerformanceEntry {
			@Type("DOMString")
			get name(): string {
				return visibleName(String(super.name));
			}

			@Arguments()
			@Returns("object")
			toJSON(): object {
				return withVisibleName(super.toJSON());
			}
		},
	);

	// both override PerformanceEntry's toJSON with their own, so patching the
	// base is not enough
	client.Intercept(
		class extends PerformanceResourceTiming {
			@Arguments()
			@Returns("object")
			toJSON(): object {
				return withVisibleName(super.toJSON());
			}
		},
	);

	client.Intercept(
		class extends PerformanceNavigationTiming {
			@Arguments()
			@Returns("object")
			toJSON(): object {
				return withVisibleName(super.toJSON());
			}
		},
	);

	if ("LargestContentfulPaint" in self) {
		const LCP = (self as unknown as { LargestContentfulPaint: any })
			.LargestContentfulPaint;
		if (LCP?.prototype) {
			if ("url" in LCP.prototype) {
				client.RawTrap(
					LCP.prototype,
					"url",
					{
						get(ctx) {
							return visibleName(String(ctx.get()));
						},
					},
					"LargestContentfulPaint.prototype.url",
				);
			}
			if ("toJSON" in LCP.prototype) {
				client.RawProxy(
					LCP.prototype,
					"toJSON",
					{
						apply(ctx) {
							return ctx.return(withVisibleName(ctx.call()));
						},
					},
					"LargestContentfulPaint.prototype.toJSON",
				);
			}
		}
	}

	if ("PerformanceScriptTiming" in self) {
		const PST = (self as unknown as { PerformanceScriptTiming: any })
			.PerformanceScriptTiming;
		if (PST?.prototype) {
			if ("sourceURL" in PST.prototype) {
				client.RawTrap(
					PST.prototype,
					"sourceURL",
					{
						get(ctx) {
							return visibleName(String(ctx.get()));
						},
					},
					"PerformanceScriptTiming.prototype.sourceURL",
				);
			}
			if ("toJSON" in PST.prototype) {
				client.RawProxy(
					PST.prototype,
					"toJSON",
					{
						apply(ctx) {
							return ctx.return(withVisibleName(ctx.call()));
						},
					},
					"PerformanceScriptTiming.prototype.toJSON",
				);
			}
		}
	}

	// https://w3c.github.io/performance-timeline/#extensions-to-the-performance-interface
	client.Intercept(
		class extends Performance {
			@Arguments()
			@Returns("sequence<PerformanceEntry>")
			getEntries(): PerformanceEntry[] {
				return visible(super.getEntries());
			}

			@Arguments("DOMString")
			@Returns("sequence<PerformanceEntry>")
			getEntriesByType(type: string): PerformanceEntry[] {
				return visible(super.getEntriesByType(type));
			}

			@Arguments("DOMString", "optional DOMString?")
			@Returns("sequence<PerformanceEntry>")
			getEntriesByName(name: string, type?: string | null): PerformanceEntry[] {
				return byName(
					type === undefined || type === null
						? super.getEntries()
						: super.getEntriesByType(type),
					name,
				);
			}
		},
	);

	if ("PerformanceObserver" in self) {
		client.Intercept(
			class extends PerformanceObserver {
				@Constructor("PerformanceObserverCallback")
				static konstructor(callback: PerformanceObserverCallback) {
					if (typeof callback !== "function") {
						return new this(callback);
					}
					const wrapped: PerformanceObserverCallback = function (
						this: PerformanceObserver,
						list: PerformanceObserverEntryList,
						observer: PerformanceObserver,
					) {
						const rawEntries = new client.native.PerformanceObserverEntryList(
							list,
						).getEntries() as PerformanceEntry[];
						if (visible(rawEntries).length === 0) return;
						return Reflect_apply(callback, this, [list, observer]);
					};
					return new this(wrapped);
				}

				@Arguments()
				@Returns("sequence<PerformanceEntry>")
				takeRecords(): PerformanceEntry[] {
					return visible(super.takeRecords());
				}
			},
		);
	}

	client.Intercept(
		class extends PerformanceObserverEntryList {
			@Arguments()
			@Returns("sequence<PerformanceEntry>")
			getEntries(): PerformanceEntry[] {
				return visible(super.getEntries());
			}

			@Arguments("DOMString")
			@Returns("sequence<PerformanceEntry>")
			getEntriesByType(type: string): PerformanceEntry[] {
				return visible(super.getEntriesByType(type));
			}

			// `optional DOMString?`, exactly as on `Performance` above. Declared
			// non-nullable, an explicit null was converted to the string "null" and
			// filtered against a type nothing has, so `getEntriesByName(n, null)`
			// always answered empty where it means "any type"
			@Arguments("DOMString", "optional DOMString?")
			@Returns("sequence<PerformanceEntry>")
			getEntriesByName(name: string, type?: string | null): PerformanceEntry[] {
				return byName(
					type === undefined || type === null
						? super.getEntries()
						: super.getEntriesByType(type),
					name,
				);
			}
		},
	);
}
