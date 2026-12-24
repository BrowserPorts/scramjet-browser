import { rewriteCss } from "@rewriters/css";
import { rewriteHtml, rewriteSrcset } from "@rewriters/html";
import {
	frozenBaseUrl,
	isFragmentOnly,
	rewriteUrl,
	sameDocumentUrl,
	splitFragment,
	unrewriteBlob,
	URLMeta,
} from "@rewriters/url";
import { ScramjetContext } from "@/shared";
import { parseDeclarativeRefresh } from "./refresh";
import {
	_URL,
	String_charCodeAt,
	String_startsWith,
	String_substring,
	String_toLowerCase,
	String_trim,
} from "./snapshot";

/**
 * The SVG elements whose `href` is a URL reference that is fetched or
 * navigated. Shared between the modern `href` and the legacy `xlink:href`,
 * which every one of them still honours: a rule for one and not the other is
 * a hole with the other's name on it.
 */
const svgUrlReferences = [
	"use",
	"textPath",
	"mpath",
	"feImage",
	"animate",
	"animateMotion",
	"animateTransform",
	"set",
	"discard",
	"linearGradient",
	"radialGradient",
	"pattern",
	"filter",
];

/** Whether `rel`, an ordered set of ASCII-whitespace-separated tokens, holds `token`. */
function hasRelToken(rel: string, token: string): boolean {
	rel = String_toLowerCase(rel);
	let start = 0;
	for (let i = 0; i <= rel.length; i++) {
		const c = i < rel.length ? String_charCodeAt(rel, i) : 0x20;
		if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d) {
			if (i > start && String_substring(rel, start, i) === token) return true;
			start = i + 1;
		}
	}

	return false;
}

/**
 * Whether a link is a `fetch` preload - one whose body, like `fetch()`'s, is
 * served to the page as-is.
 */
export function isFetchPreload(getAttr: (name: string) => string | null) {
	const rel = getAttr("rel");
	const as = getAttr("as");

	return (
		rel !== null &&
		as !== null &&
		hasRelToken(rel, "preload") &&
		String_toLowerCase(as) === "fetch"
	);
}

/**
 * The origin a srcdoc document gets from the page that sets it, as a URL.
 *
 * An about:blank or srcdoc page has no origin in its own URL, whose `origin`
 * is the string "null" and parses as nothing. It inherits its creator's, which
 * its base URL carries. A page with no tuple origin at all, such as a `data:`
 * document, hands on its own URL.
 */
function srcdocOrigin(meta: URLMeta): _URL {
	if (meta.origin.origin !== "null") return new _URL(meta.origin.origin);
	if (meta.base.origin !== "null") return new _URL(meta.base.origin);

	return meta.origin;
}

export const htmlRules: {
	[key: string]: "*" | string[] | ((...any: any[]) => string | null);
	fn: (
		value: string,
		context: ScramjetContext,
		meta: URLMeta,
		getAttr: (name: string) => string | null,
	) => string | null;
}[] = [
	{
		fn: (value, context, meta) => rewriteUrl(value, context, meta),

		// url rewrites (non-subresource or navigation/embed elements)
		src: ["embed", "input", "fencedframe", "portal"],
		href: ["image"],
		data: ["object"],
		background: ["body", "table", "td", "th", "tr"],
		codebase: ["object"],
		action: ["form"],
		formaction: ["button", "input", "textarea", "submit"],
		// `image` exists in both vocabularies; the SVG one also takes the
		// legacy spelling
		"xlink:href": ["image"],
	},
	{
		// Space/comma-separated archive URLs on <object archive="...">
		fn: (value, context, meta) => {
			if (!String_trim(value)) return value;
			return value.replace(/[^,\s]+/g, (part) =>
				rewriteUrl(part, context, meta),
			);
		},
		archive: ["object"],
	},
	{
		// MathML Core allows `href` on MathML elements. Listed explicitly so it
		// never overlaps with HTML `a`/`area`/`base`/`link`/`script`/`image`.
		fn: (value, context, meta) => {
			if (isFragmentOnly(value)) return value;
			return rewriteUrl(value, context, meta, { navigateType: "link" });
		},
		href: [
			"math",
			"mrow",
			"mi",
			"mn",
			"mo",
			"ms",
			"mtext",
			"mfrac",
			"msqrt",
			"mroot",
			"mstyle",
			"merror",
			"mpadded",
			"mphantom",
			"msub",
			"msup",
			"msubsup",
			"munder",
			"mover",
			"munderover",
			"mmultiscripts",
			"mtable",
			"mtr",
			"mtd",
			"semantics",
		],
	},
	{
		// Space-separated ping beacon URLs on `<a ping>` / `<area ping>`:
		// rewrite each token in-place so beacons route through Scramjet while
		// preserving content attribute position and mirror readback.
		fn: (value, context, meta) => {
			if (!String_trim(value)) return value;
			return value.replace(/\S+/g, (part) => rewriteUrl(part, context, meta));
		},
		ping: ["a", "area"],
	},
	{
		fn: (value, context, meta) => {
			if (meta.uncontrolledSubresources && String_trim(value) === "") {
				return "";
			}
			const rewritten = rewriteUrl(value, context, meta);
			if (
				meta.uncontrolledSubresources &&
				String_startsWith(rewritten, context.prefix.href)
			) {
				return null;
			}

			return rewritten;
		},

		src: ["img", "track"],
		poster: ["video"],
	},
	{
		// https://html.spec.whatwg.org/multipage/links.html#following-hyperlinks-2
		//
		// A fragment-only href is left as it is. The browser resolves a
		// hyperlink's URL when it is followed, against the document's base URL
		// *at that time*, and then compares it with the document's URL to
		// decide whether this is a fragment navigation. Left relative, `#x`
		// resolves against the real URL the document has right then - after
		// any number of hash changes and `pushState`s - and so stays in the
		// document exactly when the site's would. The real base it resolves
		// against, if there is one, is a proxy URL as well (the `base` rule
		// below), so it cannot resolve out of the proxy.
		//
		// Any other href that names this same document is sent to its real
		// URL by `rewriteUrl`, which is as close as a URL fixed when it is
		// written can get.
		fn: (value, context, meta) => {
			if (isFragmentOnly(value)) return value;

			return rewriteUrl(value, context, meta, { navigateType: "link" });
		},

		href: ["a", "area"],
		// the SVG `a` also takes the legacy spelling
		"xlink:href": ["a"],
	},
	{
		// https://html.spec.whatwg.org/multipage/semantics.html#set-the-frozen-base-url
		//
		// The base element's href is resolved against the document's fallback
		// base URL - never against the document base URL it is itself setting.
		//
		// It is rewritten because the browser resolves against it too, for
		// everything scramjet leaves relative - fragment-only hyperlinks above
		// all. Left pointing at the site, `#x` would resolve to the site's real
		// URL and navigate out of the proxy. A base that names the document
		// itself is its real URL, so that `#x` resolved against it is still in
		// the document. One the browser ignores - `data:`,
		// `javascript:`, not a URL - is left as it is, for the browser to
		// ignore it too.
		fn: (value, context, meta) => {
			const base = frozenBaseUrl(value, meta.fallbackBase ?? meta.origin);
			if (!base) return value;

			const [withoutFragment, fragment] = splitFragment(base.href);

			return (
				sameDocumentUrl(withoutFragment, fragment, meta) ??
				rewriteUrl(base.href, context, meta)
			);
		},

		href: ["base"],
	},
	{
		fn: (value, context, meta, getAttr) => {
			if (meta.uncontrolledSubresources && String_trim(value) === "") {
				const rel = getAttr("rel");
				if (
					rel === null ||
					hasRelToken(rel, "stylesheet") ||
					hasRelToken(rel, "icon")
				) {
					return "";
				}
			}
			const isModule =
				getAttr("type")?.toLowerCase() === "module" ||
				getAttr("rel")?.toLowerCase() === "modulepreload";

			const rewritten = rewriteUrl(value, context, meta, {
				isModule,
			});
			if (
				meta.uncontrolledSubresources &&
				String_startsWith(rewritten, context.prefix.href)
			) {
				const rel = getAttr("rel");
				// Strip live src on <script> and live href on stylesheet/icon <link>
				// so the uncontrolled document's parser does not ask the host origin;
				// uncontrolled.ts relays them through a controlled ancestor's fetch.
				if (
					rel === null ||
					hasRelToken(rel, "stylesheet") ||
					hasRelToken(rel, "icon")
				) {
					return null;
				}
			}

			return rewritten;
		},

		src: ["script"],
		// an SVG script takes its source from `href`, not `src` - and it is a
		// script like any other, run in the proxy's origin
		href: ["link", "script"],
		"xlink:href": ["script"],
	},
	{
		fn: (value, context, meta) => {
			const url = rewriteUrl(value, context, meta, {
				topFrame: meta.topFrameName,
				parentFrame: meta.parentFrameName,
				isIframe: "1",
			});

			return url;
		},
		src: ["iframe", "frame"],
	},
	{
		// is this a good idea?
		fn: (_value, _context, _meta) => {
			return null;
		},
		sandbox: ["iframe"],
	},
	{
		fn: (value, context, meta) => {
			if (value.startsWith("blob:")) {
				// for media elements specifically they must take the original blob
				// because they can't be fetch'd. A codec leaves blobs as written
				if (context.codec) return value;
				return unrewriteBlob(value, context, meta);
			}
			if (meta.uncontrolledSubresources && String_trim(value) === "") {
				return "";
			}

			const rewritten = rewriteUrl(value, context, meta);
			if (
				meta.uncontrolledSubresources &&
				String_startsWith(rewritten, context.prefix.href)
			) {
				return null;
			}

			return rewritten;
		},
		src: ["video", "audio", "source"],
	},
	{
		// https://w3c.github.io/webappsec-subresource-integrity/ - never
		// enforced. The body the browser sees is the rewritten one, which no
		// digest the page computed can match, so the live attribute is blanked
		// (not removed, so `[integrity]` still matches in a stylesheet) and the
		// resource loads whatever its digest.
		//
		// A `fetch` preload keeps its digest: its body is not rewritten, and the
		// `fetch()` it is for keeps its own `integrity`, which the browser only
		// matches to a preload holding the same one - blanking this one would
		// fetch everything twice. `client/attributes` re-runs this when `rel` or
		// `as` changes, so the order they are set in does not matter
		fn: (value, _context, _meta, getAttr) =>
			isFetchPreload(getAttr) ? value : "",

		integrity: ["script", "link"],
	},
	{
		fn: () => null,

		// csp stuff that must be deleted
		nonce: "*",
		csp: ["iframe"],
		credentialless: ["iframe"],
	},
	{
		fn: (value, context, meta) => {
			// In uncontrolled documents, strip srcset/imagesrcset so <img> falls
			// back cleanly to the relayed `src` instead of requesting proxy paths
			// directly from the host origin.
			if (meta.uncontrolledSubresources) return null;

			return rewriteSrcset(value, context, meta);
		},

		// srcset
		srcset: ["img", "source"],
		imagesrcset: ["link"],
	},
	{
		fn: (value, context, meta) =>
			rewriteHtml(
				value,
				context,
				{
					// Per HTML spec, srcdoc inherits the container document's full base URL
					// as its fallback base URL, while its origin is the container's origin.
					origin: srcdocOrigin(meta),
					base: meta.base,
					fallbackBase: meta.base,
					topFrameName: meta.topFrameName,
					parentFrameName: meta.parentFrameName,
					initiatorOrigin: meta.initiatorOrigin,
					uncontrolledSubresources: meta.uncontrolledSubresources,
				},
				{
					loadScripts: true,
					inline: true,
					source: meta.origin.href,
					apisource: "set HTMLIFrameElement.prototype.srcdoc",
				},
			),

		// srcdoc
		srcdoc: ["iframe"],
	},
	{
		fn: (value, context, meta) =>
			rewriteCss(value, context, meta, "declarations"),
		style: "*",
	},
	{
		fn: (value, context, meta) => {
			// ASCII case-insensitive keywords - `_TOP` is `_top`, and would reach
			// the real top frame left as it is. No name means this is the frame
			// the keyword names: `_self`, not a missing target, which would let
			// the form's or the base element's take over.
			//
			// The service worker only knows the names a request carried, and a
			// document it serves may name none: it writes `_self` there too,
			// which stays in the frame, and the client puts the real target in
			// place when the link or form is used (see `dom/targets.ts`)
			const keyword = String_toLowerCase(value);
			if (keyword === "_top" || keyword === "_unfencedtop")
				return meta.topFrameName ?? "_self";
			else if (keyword === "_parent") return meta.parentFrameName ?? "_self";
			else return value;
		},
		target: ["a", "area", "base", "form"],
		formtarget: ["button", "input"],
	},
	{
		// svg elements with an href property
		fn: (value, context, meta) => {
			// a reference to an element in this same document, which the
			// browser only looks up locally when the URL is fragment-only
			if (isFragmentOnly(value)) return value;

			return rewriteUrl(value, context, meta);
		},
		href: svgUrlReferences,
		"xlink:href": svgUrlReferences,
	},
	{
		// https://html.spec.whatwg.org/multipage/semantics.html#attr-meta-http-equiv-refresh -
		// only a URL once `http-equiv` says so. `dom/element.ts` re-runs this
		// when `http-equiv` changes, so the order the two are set in does not
		// matter
		fn: (value, context, meta, getAttr) => {
			const equiv = getAttr("http-equiv")?.toLowerCase();
			// a policy is the client's to enforce: the browser would apply it to
			// the proxy's URLs, so it stays in the mirror alone
			if (equiv === "content-security-policy") return null;
			if (equiv !== "refresh") return value;

			const refresh = parseDeclarativeRefresh(value);
			if (!refresh || refresh.url === null || refresh.url.length === 0) {
				return value;
			}

			return (
				value.slice(0, refresh.urlStart) +
				// the document navigating itself, so `#x` is a fragment
				// navigation like any other
				rewriteUrl(refresh.url.trim(), context, meta, {
					navigateType: "location",
				}) +
				value.slice(refresh.urlEnd)
			);
		},
		content: ["meta"],
	},
];
