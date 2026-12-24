import { ScramjetClient } from "@client/index";
import {
	type ImportMapState,
	parseImportMaps,
	prefixImportURL,
	resolveWithImportMaps,
} from "@rewriters/importmap";
import {
	Object_defineProperty,
	Object_isExtensible,
	Promise_reject,
	String_indexOf,
	String_startsWith,
	_URL,
	_WeakMap,
} from "@/shared/snapshot";

// import() and import.meta are only rewritten into these helpers in rewritten code
export const enabled = (client: ScramjetClient) =>
	!client.flagEnabled("realmExecution");

export default function (client: ScramjetClient, self: Self) {
	const NativeFunction = new client.native.window(self).Function;
	let boundimport: (url: string, options?: any) => Promise<any>;
	try {
		boundimport = NativeFunction(
			"url",
			"options",
			"return arguments.length > 1 ? import(url, options) : import(url)",
		);
	} catch {
		boundimport = NativeFunction("url", "return import(url)");
	}

	/**
	 * The import maps the document has registered, as the page wrote them.
	 *
	 * Resolved here rather than left to the browser, because the browser
	 * resolves an `import()` against the *calling script's* URL - and every
	 * dynamic import is called from `boundimport`, a function of scramjet's own,
	 * whose URL no scope the page wrote will ever match.
	 *
	 * Null in a worker, which has no import maps, and in a document with none.
	 */
	// parsed once per set of maps (and base): normalizing a map is linear in
	// its entries, and every `import()` asks
	let parsedKey: string | null = null;
	let parsed: ImportMapState | null = null;

	const importMaps = (): ImportMapState | null => {
		const document = client.global.document as Document | undefined;
		if (!document) return null;

		const sources = client.text.registeredImportMaps(document);
		if (sources.length === 0) return null;

		const base = client.meta.base;
		const key = base.href + "\u0000" + sources.join("\u0000");
		if (key !== parsedKey) {
			parsed = parseImportMaps(sources, base);
			parsedKey = key;
		}

		return parsed;
	};

	const callImport = (targetUrl: string, hasOptions: boolean, options: any) =>
		hasOptions ? boundimport(targetUrl, options) : boundimport(targetUrl);

	const importFn = function (base: string, rawUrl: unknown, options?: any) {
		const hasOptions = arguments.length > 2;
		let url: string;
		try {
			// Template literal uses ECMAScript ToString, throwing TypeError on Symbol.
			url = `${rawUrl as any}`;
		} catch (err) {
			return Promise_reject(err);
		}

		const maps = importMaps();

		let resolved: _URL | null = null;
		if (maps) {
			const match = resolveWithImportMaps(maps, url, base);
			// a null entry, or one that backtracks out of its prefix: the
			// browser refuses those outright
			if (match === "blocked") {
				return Promise_reject(
					client.errors.typeError({
						detail: `Failed to resolve module specifier '${url}'`,
					}),
				);
			}
			// through a prefix entry: the URL a static import of the same
			// specifier gets, or the module would be loaded and run twice
			if (match?.viaPrefix) {
				return callImport(
					prefixImportURL(
						match.viaPrefix.address,
						match.viaPrefix.rest,
						client.context,
						client.meta,
					),
					hasOptions,
					options,
				);
			}
			resolved = match?.url ?? null;
		}

		if (
			!resolved &&
			(String_indexOf(url, ":") !== -1 ||
				String_startsWith(url, "/") ||
				String_startsWith(url, "."))
		) {
			try {
				resolved = new _URL(url, base);
			} catch (err) {
				return Promise_reject(err);
			}
		}

		// a bare specifier no map knows: the native's to refuse
		if (!resolved) return callImport(url, hasOptions, options);

		// the map's `integrity` is not enforced - see `rewriters/importmap`
		return callImport(
			client.rewriteUrl(resolved.href, { isModule: true }),
			hasOptions,
			options,
		);
	};
	client.box.shimValues.add(importFn);
	Object_defineProperty(self, client.config.globals.importfn, {
		value: importFn,
		writable: false,
		configurable: false,
		enumerable: false,
	});

	const patchedMetas = new _WeakMap<object, true>();
	const metaFn = function (metaobj: any, base: string) {
		if (metaobj && typeof metaobj === "object" && !patchedMetas.has(metaobj)) {
			patchedMetas.set(metaobj, true);
			if (Object_isExtensible(metaobj)) {
				const nativeResolve = metaobj.resolve;
				metaobj.url = base;
				const resolveImpl = (rawUrl: unknown) => {
					const url = `${rawUrl as any}`;
					const maps = importMaps();
					if (maps) {
						const match = resolveWithImportMaps(maps, url, base);
						if (match === "blocked") {
							throw client.errors.typeError({
								detail: `Failed to resolve module specifier '${url}'`,
							});
						}
						if (match?.viaPrefix) {
							return new _URL(match.viaPrefix.rest, match.viaPrefix.address)
								.href;
						}
						if (match?.url) return match.url.href;
					}
					if (
						String_indexOf(url, ":") === -1 &&
						!String_startsWith(url, "/") &&
						!String_startsWith(url, ".")
					) {
						throw client.errors.typeError({
							detail: `Failed to resolve module specifier '${url}'`,
						});
					}
					return new _URL(url, base).href;
				};
				const resolveFn =
					typeof nativeResolve === "function"
						? new Proxy(nativeResolve, {
								apply(_target, _thisArg, args) {
									return resolveImpl(args[0]);
								},
							})
						: resolveImpl;
				if (typeof nativeResolve === "function") {
					client.box.unproxy.set(resolveFn, nativeResolve);
				}
				metaobj.resolve = resolveFn;
			}
		}

		return metaobj;
	};
	client.box.shimValues.add(metaFn);
	Object_defineProperty(self, client.config.globals.metafn, {
		value: metaFn,
		writable: false,
		configurable: false,
		enumerable: false,
	});
}
