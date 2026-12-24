import { flagEnabled, ScramjetContext } from "@/shared";
import type { UrlCodec } from "@/plugins/types";
import { QP } from "@/fetch/parse";
import { isJavascriptUrl, parserReadableUrl } from "@rewriters/javascript-url";
import {
	JAVASCRIPT_URL_LABEL,
	REALM_INERT_JAVASCRIPT_URL,
} from "@rewriters/realm";
import {
	isOxcParsePanic,
	scriptTextRewriter,
	SYNTAX_ERROR_STUB,
} from "@rewriters/script-text";

import {
	_Map,
	_URL,
	_URLSearchParams,
	_Uint8Array,
	_Blob,
	selfLocation,
	String,
	String_charCodeAt,
	String_indexOf,
	String_slice,
	String_startsWith,
	String_substring,
	URL_createObjectURL,
	URL_revokeObjectURL,
} from "../snapshot";

export { isJavascriptUrl, parserReadableUrl };

// user: manually triggered navigation
// link: the href of a hyperlink, followed when it is activated
// location: location = ..., and everything else a script navigates with
//
// Any of them marks the URL as one a document navigates to, which is what
// lets a fragment navigation stay in the document - see `rewriteUrl`.
export type NavigationType = "user" | "link" | "location";

export type RewriteUrlOptions = {
	isModule?: boolean;
	navigateType?: NavigationType;
	topFrame?: string;
	parentFrame?: string;
	isIframe?: string;
	mode?: string;
	credentials?: string;
	opaqueInitiator?: boolean;
	destination?: RequestDestination;
};

export type URLMeta = {
	origin: _URL;
	base: _URL;
	/** Fallback base URL for `<base href>` resolution (e.g. container base for srcdoc). */
	fallbackBase?: _URL;
	/**
	 * The URL the browser has for the document `origin` is the URL of: the
	 * proxy URL it was loaded from, or the one a history entry has since moved
	 * it to. Only a document has one.
	 *
	 * It is what a navigation to that same document has to go to, rather than
	 * to a freshly rewritten URL - see `rewriteUrl`.
	 */
	rawUrl?: string;
	topFrameName?: string;
	parentFrameName?: string;
	/**
	 * The origin of the document or worker the requests made from here are
	 * that environment's own requests, when it is not `origin`'s: a stylesheet
	 * or module, whose fonts and imports are fetched by the document that
	 * loaded it. It is their Origin, SameSite context and Sec-Fetch-Site, where
	 * `origin` - the stylesheet's - is still their referrer's.
	 */
	initiatorOrigin?: string;
	/**
	 * True when the HTML being rewritten will be parsed in a document not
	 * controlled by the service worker (such as an initial `about:blank` or a
	 * `srcdoc` inside one), so subresource URL attributes are left mirrored
	 * only and relayed through a controlled ancestor's fetch on load.
	 */
	uncontrolledSubresources?: boolean;
};

/**
 * A serialized URL split at its fragment: everything before the `#`, and the
 * fragment with its `#` - or null when there is none.
 *
 * Null and empty are different fragments: `page#` has one, and navigating to
 * it scrolls to the top without leaving the document, where `page` reloads.
 * `URL.hash` answers "" for both, so the serialization is read instead. The
 * serializer percent-encodes a `#` anywhere else, so the first one is the
 * delimiter.
 */
export function splitFragment(href: string): [string, string | null] {
	const index = String_indexOf(href, "#");
	if (index === -1) return [href, null];

	return [String_substring(href, 0, index), String_substring(href, index)];
}

/**
 * Whether `url`, as written, is a fragment-only URL like `#top`: one that
 * names a part of the document it appears in, whatever that document's URL.
 *
 * The URL parser strips leading C0 controls and spaces, and tabs and newlines
 * anywhere, so `" #top"` is one too.
 */
export function isFragmentOnly(url: string): boolean {
	for (let i = 0; i < url.length; i++) {
		const c = String_charCodeAt(url, i);
		if (c <= 0x20) continue;

		return c === 0x23;
	}

	return false;
}

/**
 * The real URL of the document `meta` describes, with `fragment`, when the
 * rest of the URL is that document's - or null.
 *
 * https://html.spec.whatwg.org/multipage/browsing-the-web.html#navigate -
 * a navigation is to a fragment, and stays in the document, when the target
 * URL has a fragment and *equals the document's URL* without it. The browser
 * makes that comparison on the real URLs, and a freshly rewritten one almost
 * never equals the document's: it carries the query parameters of whoever is
 * navigating now (`$io`, `$rfp`, ...), and the document's carries those of
 * whoever loaded it. So `#x` would reload the page instead of scrolling.
 *
 * Built on the document's own URL instead, the two compare exactly as the
 * site's URLs do, and the browser applies its own rules to them.
 */
export function sameDocumentUrl(
	withoutFragment: string,
	fragment: string | null,
	meta: URLMeta,
): string | null {
	if (meta.rawUrl === undefined) return null;
	if (splitFragment(meta.origin.href)[0] !== withoutFragment) return null;

	return splitFragment(meta.rawUrl)[0] + (fragment ?? "");
}

/**
 * https://html.spec.whatwg.org/multipage/semantics.html#set-the-frozen-base-url -
 * a base element's href parsed against the document's fallback base URL, or
 * null when it does not set a base URL at all: it does not parse, or it is a
 * `data:` or `javascript:` URL, which the browser ignores.
 */
export function frozenBaseUrl(
	href: string,
	fallback: string | URL,
): _URL | null {
	const url = tryCanParseURL(href, fallback);
	if (!url || url.protocol === "data:" || url.protocol === "javascript:")
		return null;

	return url;
}

/** Longer referrers are cut down to their origin, as Chrome does. */
export const MAX_REFERRER_LENGTH = 4096;

function tryCanParseURL(url: string, origin?: string | URL): _URL | null {
	try {
		return new _URL(url, origin);
	} catch {
		return null;
	}
}

/**
 * Everything in a blob URL after its origin. The fragment is not part of the
 * blob's identity, but it is part of the URL: a media fragment (`#t=10`) seeks
 * the video, and `#page=2` opens a PDF on its second page.
 */
function blobTail(blob: _URL): string {
	return String_substring(blob.href, blob.origin.length);
}

export function rewriteBlob(
	url: string,
	context: ScramjetContext,
	meta: URLMeta,
) {
	const inner = String_substring(url, "blob:".length);
	if (String_startsWith(inner, "null/")) {
		const targetOrigin =
			meta.origin.origin !== "null"
				? meta.origin.origin
				: meta.base.origin !== "null"
					? meta.base.origin
					: "null";
		return "blob:" + targetOrigin + String_substring(inner, "null".length);
	}
	const blob = new _URL(inner);

	return "blob:" + meta.origin.origin + blobTail(blob);
}

export function unrewriteBlob(
	url: string,
	context: ScramjetContext,
	_meta: URLMeta,
) {
	const inner = String_substring(url, "blob:".length);
	if (String_startsWith(inner, "null/")) {
		return (
			"blob:" + context.prefix.origin + String_substring(inner, "null".length)
		);
	}
	const blob = new _URL(inner);

	return "blob:" + context.prefix.origin + blobTail(blob);
}

/**
 * A URL through the context's codec, for a runtime without the proxy's wire
 * format: a URL the codec owns maps to where the codec put it, and everything
 * else stays as written, since it loads from where it is
 */
function rewriteUrlWithCodec(
	url: string,
	codec: UrlCodec,
	context: ScramjetContext,
	meta: URLMeta,
): string {
	if (
		String_startsWith(url, "blob:") ||
		String_startsWith(url, "data:") ||
		String_startsWith(url, "mailto:") ||
		String_startsWith(url, "about:")
	)
		return url;
	let base = meta.base.href;
	if (String_startsWith(base, "about:") && selfLocation)
		base = unrewriteUrl(selfLocation.href, context);
	const realUrl = tryCanParseURL(url, base);
	if (!realUrl) return url;

	return codec.encode(realUrl, { base: meta.base }) ?? url;
}

/**
 * A data: URL on the proxy's wire, through the same codec as every other URL.
 *
 * Appended raw, the URL sat in a path, where the browser owns the bytes:
 * `data:/../` lost its `..`, and the payload was read back from a normalized
 * path that carries neither query nor fragment. The URL parser canonicalizes
 * it first, which also turns a lone surrogate into U+FFFD where the codec
 * would throw on it. One that does not parse is left as written.
 *
 * Its fragment stays outside the encoded part, raw, as every URL's does, so a
 * later `location.hash` replaces it rather than adding to it.
 */
const MAX_DATA_CONTROL_BLOB_BYTES = 32 * 1024 * 1024;
const dataControlBlobs = new _Map<string, { url: string; bytes: number }>();
let dataControlBlobBytes = 0;

function getOrCreateDataControlBlob(payload: string): string {
	const existing = dataControlBlobs.get(payload);
	if (existing) {
		// Refresh LRU position.
		dataControlBlobs.delete(payload);
		dataControlBlobs.set(payload, existing);
		return existing.url;
	}
	const blob = new _Blob([payload]);
	const bytes = blob.size;
	const objectUrl = URL_createObjectURL(blob);
	dataControlBlobs.set(payload, { url: objectUrl, bytes });
	dataControlBlobBytes += bytes;

	while (
		dataControlBlobBytes > MAX_DATA_CONTROL_BLOB_BYTES &&
		dataControlBlobs.size > 1
	) {
		const oldestKey = dataControlBlobs.keys().next().value;
		if (oldestKey === undefined) break;
		const oldest = dataControlBlobs.get(oldestKey)!;
		dataControlBlobs.delete(oldestKey);
		dataControlBlobBytes -= oldest.bytes;
		try {
			URL_revokeObjectURL(oldest.url);
		} catch {
			// ignore
		}
	}

	return objectUrl;
}

function rewriteDataUrl(
	url: string,
	context: ScramjetContext,
	meta: URLMeta,
): string {
	// chrome refuses a request to a service worker with a URL over 2MB
	const URL_MAX_LENGTH = 1024 * 1024 * 2;
	const BUFFER = 1024;

	const normalized = tryCanParseURL(url);
	if (!normalized) return url;
	const [payload, fragment] = splitFragment(normalized.href);
	const encoded = context.interface.codecEncode(payload);

	// measured on the wire, which the codec makes longer than the input
	if (
		context.prefix.href.length +
			encoded.length +
			(fragment?.length ?? 0) +
			BUFFER <=
		URL_MAX_LENGTH
	) {
		return context.prefix.href + encoded + (fragment ?? "");
	}

	// Too long to travel: parked in a deduplicated, byte-capped control blob
	// holding the data: URL's text, not its decoded bytes.
	const objectUrl = getOrCreateDataControlBlob(payload);

	return (
		context.prefix.href +
		rewriteBlob(objectUrl, context, meta) +
		"?" +
		QP.fakeDataURL +
		"=1" +
		(fragment ?? "")
	);
}

export function rewriteUrl(
	url: string | URL,
	context: ScramjetContext,
	meta: URLMeta,
	options?: RewriteUrlOptions,
) {
	url = String(url);

	if (isJavascriptUrl(url)) {
		// The browser refuses a javascript: URL its policy has no 'unsafe-inline' for, and the
		// code in it must not run in this document's own realm. The client runs it in the
		// realm when the link or form is used, from the copy kept in the original attribute.
		if (flagEnabled("realmExecution", context)) {
			return REALM_INERT_JAVASCRIPT_URL;
		}
		// a runtime without the script rewriter leaves script text as written
		const rewriteJs = scriptTextRewriter(context);
		if (!rewriteJs) return url;

		try {
			return (
				"javascript:" +
				rewriteJs(
					String_slice(parserReadableUrl(url), "javascript:".length),
					JAVASCRIPT_URL_LABEL,
					context,
					meta,
				)
			);
		} catch (err) {
			if (isOxcParsePanic(err)) return "javascript:" + SYNTAX_ERROR_STUB;
			throw err;
		}
	} else if (context.codec) {
		return rewriteUrlWithCodec(url, context.codec, context, meta);
	} else if (String_startsWith(url, "blob:")) {
		// Strip any page-written query string so a page cannot smuggle Scramjet
		// internal query parameters (e.g. `$dest=document`) through a blob: URL.
		const [withoutFragment, fragment] = splitFragment(url);
		const qIdx = String_indexOf(withoutFragment, "?");
		const cleanBlob =
			qIdx === -1
				? withoutFragment
				: String_substring(withoutFragment, 0, qIdx);
		const paramsInit = new _URLSearchParams();
		if (options?.isModule) paramsInit.set(QP.isModule, "module");
		if (options?.topFrame) paramsInit.set(QP.topFrame, options.topFrame);
		if (options?.parentFrame)
			paramsInit.set(QP.parentFrame, options.parentFrame);
		if (options?.isIframe) paramsInit.set(QP.isIframe, options.isIframe);
		if (options?.mode) paramsInit.set(QP.mode, options.mode);
		if (options?.credentials)
			paramsInit.set(QP.credentials, options.credentials);
		if (options?.destination)
			paramsInit.set(QP.destination, options.destination);
		const paramString = paramsInit.toString()
			? "?" + paramsInit.toString()
			: "";
		return context.prefix.href + cleanBlob + paramString + (fragment ?? "");
	} else if (String_startsWith(url, "data:")) {
		return rewriteDataUrl(url, context, meta);
	} else if (
		String_startsWith(url, "mailto:") ||
		String_startsWith(url, "about:")
	) {
		return url;
	} else {
		let base = meta.base.href;

		if (String_startsWith(base, "about:"))
			base = unrewriteUrl(selfLocation!.href, context); // jank!!!!! weird jank!!!
		const realUrl = tryCanParseURL(url, base);
		if (!realUrl) return url;

		if (realUrl.protocol != "http:" && realUrl.protocol != "https:") {
			// custom protocol. best thing to do is pass it through so it can open an app etc
			// there's also extension:// pages we might need to worry about later
			return url;
		}

		// the fragment is never sent anywhere, so it stays as it is rather than
		// going through the codec: the browser reads it off the real URL to
		// scroll to an element, match `:target`, find a text fragment, and
		// answer `location.hash` - all of which need the site's own fragment
		const [withoutFragment, fragment] = splitFragment(realUrl.href);

		// only with a fragment: without one, a navigation to the document's
		// own URL loads a new document, which is requested by whoever is
		// navigating now - and the document's real URL names whoever loaded it
		// (`$io`), so its `Sec-Fetch-Site` would be stale
		if (options?.navigateType && fragment !== null) {
			const same = sameDocumentUrl(withoutFragment, fragment, meta);
			if (same !== null) return same;
		}

		realUrl.hash = "";

		const paramsInit = new _URLSearchParams();

		if (options?.isModule) paramsInit.set(QP.isModule, "module");
		if (options?.topFrame) paramsInit.set(QP.topFrame, options.topFrame);
		if (options?.parentFrame)
			paramsInit.set(QP.parentFrame, options.parentFrame);
		if (options?.isIframe) paramsInit.set(QP.isIframe, options.isIframe);
		if (options?.mode) paramsInit.set(QP.mode, options.mode);
		if (options?.credentials)
			paramsInit.set(QP.credentials, options.credentials);
		if (options?.opaqueInitiator) paramsInit.set(QP.opaqueInitiator, "1");
		if (options?.destination)
			paramsInit.set(QP.destination, options.destination);

		// specific tracking for sec-fetch-site
		// don't send for the top level controller calling it in go()
		const source =
			meta.origin.origin !== "null"
				? meta.origin.origin
				: meta.base.origin !== "null"
					? meta.base.origin
					: "null";
		const initiator = meta.initiatorOrigin ?? source;
		if (initiator === "null") {
			paramsInit.set(QP.opaqueInitiator, "1");
		} else if (initiator !== context.prefix.origin) {
			paramsInit.set(QP.initiatorOrigin, initiator);
		}
		// the referrer's origin, where that is not the initiator's, for when the
		// browser hands over nothing but the proxy's. not on a module, whose
		// URL has to be the same whichever module imports it
		if (!options?.isModule && source !== "null" && source !== initiator) {
			paramsInit.set(QP.referrerOrigin, source);
		}

		let paramstring = "";
		if (paramsInit.toString()) paramstring = "?" + paramsInit.toString();

		return (
			context.prefix.href +
			context.interface.codecEncode(realUrl.href) +
			paramstring +
			(fragment ?? "")
		);
	}
}

/**
 * The real URL a document moves to when its URL changes without anything
 * being loaded - `history.pushState` and `replaceState` - given a `url` that
 * the document can have its URL rewritten to.
 *
 * A URL that differs from the document's only in its fragment is the
 * document's real URL with that fragment, for the same reason a fragment
 * navigation is (see `sameDocumentUrl`): the entries it makes then compare
 * with it, and with each other, exactly as the site's do.
 *
 * Any other URL is rewritten afresh, as a request the document makes itself,
 * so that it matches the URLs the document's links to it were given.
 */
export function rewriteHistoryUrl(
	url: URL,
	context: ScramjetContext,
	meta: URLMeta,
): string {
	const [withoutFragment, fragment] = splitFragment(url.href);
	if (meta.rawUrl === undefined) return rewriteUrl(url, context, meta);

	const same = sameDocumentUrl(withoutFragment, fragment, meta);
	if (same !== null) return same;

	// a scheme with no proxy URL, which only ever differs in its fragment
	if (url.protocol !== "http:" && url.protocol !== "https:") return url.href;

	return rewriteUrl(url.href, context, meta);
}

/**
 * https://html.spec.whatwg.org/multipage/nav-history-apis.html#can-have-its-url-rewritten
 *
 * A test on the two URLs alone. It says nothing about origins: an
 * about:blank or srcdoc document can take a new fragment, and nothing else,
 * whoever created it - which a comparison of origins gets wrong both ways,
 * since `about:blank#x` has an opaque origin that equals no creator's.
 */
export function canHaveItsURLRewritten(document: URL, target: URL): boolean {
	// `host` is the host and the port, so this is steps 1's five parts
	if (
		target.protocol !== document.protocol ||
		target.username !== document.username ||
		target.password !== document.password ||
		target.host !== document.host
	) {
		return false;
	}

	// the path, the query and the fragment may all change
	if (target.protocol === "http:" || target.protocol === "https:") {
		return true;
	}

	// the query and the fragment may change, but not the path
	if (target.protocol === "file:") {
		return target.pathname === document.pathname;
	}

	// anything else may only change its fragment
	return splitFragment(target.href)[0] === splitFragment(document.href)[0];
}

export function unrewriteUrl(url: string | URL, context: ScramjetContext) {
	url = String(url);
	if (context.codec) return context.codec.decode(url) ?? url;
	if (isJavascriptUrl(url)) {
		//TODO
		return url;
	} else if (String_startsWith(url, "blob:")) {
		// realistically this shouldn't happen
		return url;
	} else if (String_startsWith(url, context.prefix.href + "blob:")) {
		const raw = url.substring(context.prefix.href.length);
		// Strip proxy query params (e.g. `?$dest=worker`, `?$module=module`) while
		// preserving any `#fragment`, so `self.location.href` inside a blob worker
		// or iframe sees the clean original `blob:` URL.
		const [withoutFragment, fragment] = splitFragment(raw);
		const q = String_indexOf(withoutFragment, "?");
		const clean =
			q === -1 ? withoutFragment : String_slice(withoutFragment, 0, q);
		return clean + (fragment ?? "");
	} else if (String_startsWith(url, context.prefix.href + "data:")) {
		return url.substring(context.prefix.href.length);
	} else if (
		String_startsWith(url, "mailto:") ||
		String_startsWith(url, "about:")
	) {
		return url;
	} else if (
		String_startsWith(url, "http:") ||
		String_startsWith(url, "https:")
	) {
		const realUrl = tryCanParseURL(url);
		if (!realUrl) return url;
		if (realUrl.protocol != "http:" && realUrl.protocol != "https:") {
			// custom protocol
			return url;
		}
		if (!String_startsWith(realUrl.href, context.prefix.href)) {
			dbg.error("unrewriteurl: unexpected url", url);
			return url;
		}
		// as it was written - see `rewriteUrl`
		const fragment = splitFragment(realUrl.href)[1];
		realUrl.hash = "";
		realUrl.search = "";

		return (
			context.interface.codecDecode(
				realUrl.href.slice(context.prefix.href.length),
			) + (fragment ?? "")
		);
	} else if (url == "") {
		return url;
	} else {
		dbg.error("unrewriteurl: unexpected url", url);
		return url;
	}
}
