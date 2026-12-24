// thnank you node unblocker guy
import {
	JSON_parse,
	JSON_stringify,
	Number_isFinite,
	Object_keys,
	String_indexOf,
	String_split,
	String_substring,
	_Date,
	_Map,
} from "@/shared/snapshot";
import { isPotentiallyTrustworthy, isPublicSuffix } from "@/shared/domain";
import parse from "./set-cookie-parser";

export type Cookie = {
	name: string;
	value: string;
	path?: string;
	expires?: number;
	maxAge?: number;
	domain?: string;
	hostOnly?: boolean;
	secure?: boolean;
	httpOnly?: boolean;
	sameSite?: string; // "strict"|"lax"|"none" or titlecase variants from parsers
	partitioned?: boolean;
	createdAt?: number;
};

export type SameSiteContext = "strict" | "lax" | "cross-site";

/** What a store is told about a request it is asked for a `Cookie` header for */
export type CookieRequestContext = {
	url: URL;
	fromJs: boolean;
	sameSiteContext: SameSiteContext;
	method?: string;
	destination?: string;
	mode?: RequestMode;
	credentials?: RequestCredentials;
	cache?: RequestCache;
	rawReferrer?: string | null;
	referrer?: string;
	rawClientUrl?: URL;
	clientId?: string;
	crossSiteRedirect?: boolean;
};

/** What a store is told about a response whose `Set-Cookie` headers it is handed */
export type CookieResponseContext = {
	url: URL;
	cookies: string[];
	status: number;
	method?: string;
	destination?: string;
	mode?: RequestMode;
	credentials?: RequestCredentials;
	cache?: RequestCache;
	rawReferrer?: string | null;
	referrer?: string;
	rawClientUrl?: URL;
	clientId?: string;
	crossSiteRedirect?: boolean;
};

export type DocumentCookieContext = { url: URL };
export type DocumentSetCookieContext = { url: URL; cookie: string };

/**
 * The cookie storage scramjet depends on. `CookieJar` is the built-in one; an
 * embedder hands in its own, through the controller's `cookieJar` or
 * `registerProviders({ createCookieStore })`, for partitioned, persistent or
 * otherwise differently-scoped storage.
 *
 * `getCookies` and `dump` are synchronous because `document.cookie` is a
 * synchronous accessor. A store whose authority lives elsewhere (a worker, a
 * database) keeps a local projection to read from, and may return a promise
 * from the methods that change it.
 */
export interface CookieStore {
	/**
	 * Whether scramjet persists this store, through `dump` and `load`. False
	 * for a store that keeps its own backing: the controller then never
	 * snapshots it into its own database.
	 */
	readonly ownsPersistence: boolean;
	getCookies(
		url: URL,
		fromJs: boolean,
		sameSiteContext?: SameSiteContext,
	): string;
	/**
	 * The matching cookies as records, for the Cookie Store API. A store
	 * without it is read through `getCookies`, which carries no attributes.
	 */
	getCookieList?(
		url: URL,
		fromJs: boolean,
		sameSiteContext?: SameSiteContext,
	): Cookie[];
	setCookies(
		cookieString: string,
		url: URL,
		fromJs?: boolean,
	): unknown | Promise<unknown>;
	load(cookies: string | Record<string, Cookie>): unknown;
	clear(): unknown | Promise<unknown>;
	dump(): string;
	/**
	 * Serializes only the non-expired cookies applicable to `url`'s domain
	 * suffix chain (excluding parent host-only cookies and, when `fromJs` is
	 * true, HttpOnly cookies) so pages never receive other sites' cookies.
	 */
	dumpForOrigin?(url: URL, fromJs?: boolean): string;
	getRequestCookieHeader?(
		context: CookieRequestContext,
	): string | Promise<string>;
	setResponseCookies?(
		context: CookieResponseContext,
	): unknown | Promise<unknown>;
	getDocumentCookie?(context: DocumentCookieContext): string;
	setDocumentCookie?(
		context: DocumentSetCookieContext,
	): unknown | Promise<unknown>;
}

/**
 * The cookies a store holds for `url`, as records. A store without
 * `getCookieList` answers through `getCookies`, so the records carry a name
 * and a value and nothing else.
 */
export function cookieListFor(
	store: CookieStore,
	url: URL,
	fromJs: boolean,
): Cookie[] {
	if (store.getCookieList) return store.getCookieList(url, fromJs);
	const list: Cookie[] = [];
	const header = store.getCookies(url, fromJs);
	if (!header) return list;
	const pairs = String_split(header, "; ");
	for (let i = 0; i < pairs.length; i++) {
		const pair = pairs[i];
		const eq = String_indexOf(pair, "=");
		list[list.length] =
			eq === -1
				? { name: "", value: pair }
				: {
						name: String_substring(pair, 0, eq),
						value: String_substring(pair, eq + 1),
					};
	}

	return list;
}

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function isIpLiteral(host: string): boolean {
	return IPV4_RE.test(host) || host.includes(":");
}

/** RFC 6265 §5.1.3 domain-match check on lowercased, dot-stripped hosts. */
export function cookieDomainMatches(host: string, domain: string): boolean {
	if (host === domain) return true;
	if (isIpLiteral(host) || isIpLiteral(domain)) return false;
	return host.endsWith("." + domain);
}

function canonicalCookieId(c: Cookie): string {
	return JSON_stringify([
		c.hostOnly ? 1 : 0,
		c.domain,
		c.path,
		c.name,
		c.partitioned ? 1 : 0,
	]);
}

export class CookieJar implements CookieStore {
	/** scramjet's own jar is persisted by whoever holds it, through `dump` and `load` */
	readonly ownsPersistence = true;

	getDocumentCookie(context: DocumentCookieContext): string {
		return this.getCookies(context.url, true);
	}

	setDocumentCookie(context: DocumentSetCookieContext): boolean {
		return this.setCookies(context.cookie, context.url, true);
	}
	private cookies: Record<string, Cookie> = {};
	// Index by lowercased domain (without leading dot)
	private byDomain: _Map<string, Cookie[]> = new _Map();
	private nextOrder = 1;

	private defaultPath(url: URL): string {
		const pathname = url.pathname;
		if (!pathname || !pathname.startsWith("/")) return "/";
		const lastSlash = pathname.lastIndexOf("/");
		if (lastSlash <= 0) return "/";
		return pathname.slice(0, lastSlash);
	}

	private pathMatches(requestPath: string, cookiePath: string): boolean {
		if (requestPath === cookiePath) return true;
		if (!requestPath.startsWith(cookiePath)) return false;
		if (cookiePath.endsWith("/")) return true;
		return requestPath.charAt(cookiePath.length) === "/";
	}

	private indexCookie(c: Cookie) {
		const key = c.domain!.slice(1);
		let bucket = this.byDomain.get(key);
		if (!bucket) {
			bucket = [];
			this.byDomain.set(key, bucket);
		}
		bucket.push(c);
	}

	private unindexCookie(c: Cookie) {
		const key = c.domain!.slice(1);
		const bucket = this.byDomain.get(key);
		if (!bucket) return;
		const i = bucket.indexOf(c);
		if (i >= 0) bucket.splice(i, 1);
		if (bucket.length === 0) this.byDomain.delete(key);
	}

	private removeById(id: string) {
		const prev = this.cookies[id];
		if (prev) this.unindexCookie(prev);
		delete this.cookies[id];
	}

	setCookies(cookieString: string, url: URL, fromJs = false): boolean {
		const parsedCookies = parse(cookieString);
		const requestHost = url.hostname.toLowerCase();
		const secureOrigin = isPotentiallyTrustworthy(url);
		const now = _Date.now();
		let accepted = false;

		for (const parsedCookie of parsedCookies) {
			// RFC 6265 §5.3: non-HTTP APIs (document.cookie / CookieStore) cannot set HttpOnly.
			if (fromJs && parsedCookie.httpOnly) continue;

			// Secure cookies require a potentially trustworthy origin.
			if (parsedCookie.secure && !secureOrigin) continue;

			// Partitioned cookies require the Secure attribute.
			if (parsedCookie.partitioned && !parsedCookie.secure) continue;

			// SameSite=None requires the Secure attribute.
			const rawSameSite = parsedCookie.sameSite?.toLowerCase();
			if (rawSameSite === "none" && !parsedCookie.secure) continue;

			const lowerName = parsedCookie.name.toLowerCase();
			if (lowerName.startsWith("__secure-")) {
				if (!parsedCookie.secure || !secureOrigin) continue;
			} else if (lowerName.startsWith("__host-")) {
				if (!parsedCookie.secure || !secureOrigin) continue;
				if (parsedCookie.domain) continue;
				if (parsedCookie.path !== "/") continue;
			}

			let hostOnly = true;
			let domainKey = requestHost;

			if (parsedCookie.domain !== undefined && parsedCookie.domain !== "") {
				const trimmed = parsedCookie.domain.trim().toLowerCase();
				const stripped = trimmed.startsWith(".") ? trimmed.slice(1) : trimmed;
				if (!stripped || stripped.startsWith(".")) continue;
				if (!cookieDomainMatches(requestHost, stripped)) continue;
				if (isPublicSuffix(stripped)) {
					// RFC 6265 §5.3 step 5: if Domain is a public suffix, ignore the
					// Domain attribute when it equals the request host (storing a
					// host-only cookie), otherwise reject outright.
					if (stripped === requestHost) {
						hostOnly = true;
						domainKey = requestHost;
					} else {
						continue;
					}
				} else {
					hostOnly = false;
					domainKey = stripped;
				}
			}

			const path =
				parsedCookie.path && parsedCookie.path.startsWith("/")
					? parsedCookie.path
					: this.defaultPath(url);
			const sameSite =
				rawSameSite === "strict" ||
				rawSameSite === "lax" ||
				rawSameSite === "none"
					? rawSameSite
					: "lax";

			const expiresTime = parsedCookie.expires?.getTime();
			let expires = Number_isFinite(expiresTime) ? expiresTime : undefined;
			let maxAge: number | undefined;

			// Max-Age takes precedence over Expires per RFC 6265 §5.3.
			let deleteCookie = false;
			if (typeof parsedCookie.maxAge === "number") {
				if (Number_isFinite(parsedCookie.maxAge)) {
					if (parsedCookie.maxAge <= 0) {
						deleteCookie = true;
					} else {
						maxAge = parsedCookie.maxAge;
						expires = now + parsedCookie.maxAge * 1000;
					}
				}
			} else if (expires !== undefined && expires <= now) {
				deleteCookie = true;
			}

			const storedDomain = "." + domainKey;
			const cookie: Cookie = {
				name: parsedCookie.name,
				value: parsedCookie.value,
				domain: storedDomain,
				path,
				hostOnly,
				sameSite,
				...(expires !== undefined ? { expires } : {}),
				...(maxAge !== undefined ? { maxAge } : {}),
				...(parsedCookie.secure ? { secure: true } : {}),
				...(parsedCookie.httpOnly ? { httpOnly: true } : {}),
				...(parsedCookie.partitioned ? { partitioned: true } : {}),
			};
			const id = canonicalCookieId(cookie);
			const prev = this.cookies[id];

			// JS cannot overwrite or expire an existing HttpOnly cookie, and an
			// insecure origin cannot overwrite or expire any matching Secure cookie.
			if (fromJs && prev?.httpOnly) continue;
			if (!secureOrigin) {
				if (prev?.secure) continue;
				let shadowsSecure = false;
				let scanKey: string | undefined = requestHost;
				while (scanKey !== undefined && !shadowsSecure) {
					const bucket = this.byDomain.get(scanKey);
					if (bucket) {
						for (let b = 0; b < bucket.length; b++) {
							const existing = bucket[b];
							if (
								existing.secure &&
								existing.name === cookie.name &&
								(!existing.hostOnly || scanKey === requestHost) &&
								this.pathMatches(path, existing.path!)
							) {
								shadowsSecure = true;
								break;
							}
						}
					}
					const dot = scanKey.indexOf(".");
					scanKey = dot === -1 ? undefined : scanKey.slice(dot + 1);
				}
				if (shadowsSecure) continue;
			}

			if (deleteCookie) {
				this.removeById(id);
				accepted = true;
				continue;
			}

			// Preserve creation order when updating an existing cookie (RFC 6265 §5.3 step 11.3).
			cookie.createdAt = prev?.createdAt ?? this.nextOrder++;
			if (prev) this.unindexCookie(prev);
			this.cookies[id] = cookie;
			this.indexCookie(cookie);
			accepted = true;
		}

		return accepted;
	}

	// SameSite enforcement context passed to getCookieList / getCookies.
	// "strict"     – same-site request; all cookies allowed
	// "lax"        – cross-site top-level GET/HEAD navigation; Strict blocked, Lax+None allowed
	// "cross-site" – cross-site subresource or non-GET navigation; only None allowed
	//
	// The cookies matching `url`, as the stored records. `getCookies` serializes
	// these for a Cookie header or `document.cookie`; the Cookie Store API needs
	// the attributes too, so the matching lives here and the two share it.
	getCookieList(
		url: URL,
		fromJs: boolean,
		sameSiteContext: "strict" | "lax" | "cross-site" = "strict",
	): Cookie[] {
		const now = _Date.now();
		const hostname = url.hostname.toLowerCase();
		const pathname = url.pathname;
		const secureOrigin = isPotentiallyTrustworthy(url);
		const validCookies: Cookie[] = [];
		const expiredIds: string[] = [];

		// Walk the hostname's domain suffix chain
		let key: string | undefined = hostname;
		while (key !== undefined) {
			const bucket = this.byDomain.get(key);
			if (bucket) {
				for (const cookie of bucket) {
					if (cookie.expires !== undefined && cookie.expires <= now) {
						expiredIds.push(canonicalCookieId(cookie));
						continue;
					}

					if (cookie.hostOnly && key !== hostname) continue;
					if (cookie.secure && !secureOrigin) continue;
					if (cookie.httpOnly && fromJs) continue;
					if (!this.pathMatches(pathname, cookie.path!)) continue;

					// SameSite enforcement — compare case-insensitively since parsers may
					// return "Strict"/"Lax"/"None" (titlecase) or "strict"/"lax"/"none".
					const cs = (cookie.sameSite ?? "lax").toLowerCase();
					if (sameSiteContext === "cross-site") {
						// Only SameSite=None cookies are sent cross-site
						if (cs !== "none") continue;
					} else if (sameSiteContext === "lax") {
						// Lax top-level navigation: block Strict, allow Lax and None
						if (cs === "strict") continue;
					}
					// "strict" context: all cookies allowed (no filtering)

					validCookies.push(cookie);
				}
			}
			const dot = key.indexOf(".");
			key = dot === -1 ? undefined : key.slice(dot + 1);
		}

		for (let i = 0; i < expiredIds.length; i++) {
			this.removeById(expiredIds[i]);
		}

		// RFC 6265 §5.4: longer paths first, then earlier creation-time first.
		validCookies.sort((a, b) => {
			const pathDiff = (b.path?.length ?? 0) - (a.path?.length ?? 0);
			if (pathDiff !== 0) return pathDiff;
			return (a.createdAt ?? 0) - (b.createdAt ?? 0);
		});

		return validCookies;
	}

	getCookies(
		url: URL,
		fromJs: boolean,
		sameSiteContext: "strict" | "lax" | "cross-site" = "strict",
	): string {
		return this.getCookieList(url, fromJs, sameSiteContext)
			.map((cookie) =>
				cookie.name ? `${cookie.name}=${cookie.value}` : cookie.value,
			)
			.join("; ");
	}

	dumpForOrigin(url: URL, fromJs = true): string {
		if (url.protocol !== "http:" && url.protocol !== "https:") {
			return "{}";
		}
		const now = _Date.now();
		const hostname = url.hostname.toLowerCase();
		const secureOrigin = isPotentiallyTrustworthy(url);
		const scoped: Record<string, Cookie> = {};

		let key: string | undefined = hostname;
		while (key !== undefined) {
			const bucket = this.byDomain.get(key);
			if (bucket) {
				for (const cookie of bucket) {
					if (cookie.expires !== undefined && cookie.expires <= now) continue;
					if (cookie.hostOnly && key !== hostname) continue;
					if (cookie.httpOnly && fromJs) continue;
					if (cookie.secure && !secureOrigin) continue;
					scoped[canonicalCookieId(cookie)] = cookie;
				}
			}
			const dot = key.indexOf(".");
			key = dot === -1 ? undefined : key.slice(dot + 1);
		}

		return JSON_stringify(scoped);
	}

	load(cookies: string | Record<string, Cookie>) {
		if (typeof cookies === "object") {
			dbg.error("CookieJar.load was handed an object, not a serialized jar");
			return;
		}
		const parsed: Record<string, Cookie> = JSON_parse(cookies);
		this.cookies = {};
		this.byDomain.clear();
		const ids = Object_keys(parsed);
		for (let i = 0; i < ids.length; i++) {
			const raw = parsed[ids[i]];
			if (!raw || typeof raw !== "object") continue;
			const c: Cookie = { ...raw };
			if (typeof c.expires === "string") {
				const t = _Date.parse(c.expires as unknown as string);
				c.expires = Number_isFinite(t) ? t : undefined;
			}
			const rawDomain = (c.domain ?? "").toLowerCase();
			c.domain = rawDomain.startsWith(".") ? rawDomain : "." + rawDomain;
			c.hostOnly = !!c.hostOnly;
			if (!c.path || !c.path.startsWith("/")) c.path = "/";
			if (typeof c.createdAt === "number" && Number_isFinite(c.createdAt)) {
				if (c.createdAt >= this.nextOrder) {
					this.nextOrder = c.createdAt + 1;
				}
			} else {
				c.createdAt = this.nextOrder++;
			}
			const id = canonicalCookieId(c);
			const prev = this.cookies[id];
			if (prev) this.unindexCookie(prev);
			this.cookies[id] = c;
			this.indexCookie(c);
		}
	}

	clear() {
		this.cookies = {};
		this.byDomain.clear();
	}

	dump(): string {
		return JSON_stringify(this.cookies);
	}
}
