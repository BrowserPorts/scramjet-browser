import {
	injectedAttribute,
	internalMirrorAttribute,
	logicalMirrorAttribute,
	scriptSourceAttribute,
} from "@/runtime-identity";
import {
	type AnyNode,
	type CDATA,
	type ChildNode,
	type Document,
	DomBuilder,
	Element,
	ElementType,
	Parser,
	Text,
	parseDocument,
	render,
} from "@/shared/htmlparser";
import { type NullArray, nullArray } from "@/shared/htmlparser/safe";
import { URLMeta, frozenBaseUrl, rewriteUrl } from "@rewriters/url";
import { rewriteCss, unrewriteCss } from "@rewriters/css";
import { rewriteInjectedJs } from "@rewriters/injected";
import { rewriteImportMap } from "@rewriters/importmap";
import type { DocumentPolicy } from "@rewriters/policy";
import {
	isOxcParsePanic,
	scriptTextRewriter,
	SYNTAX_ERROR_STUB,
} from "@rewriters/script-text";
import { ScramjetContext } from "@/shared";
import { htmlRules } from "@/shared/htmlRules";
import { base64Decode, bytesToBase64 } from "@/shared/util";
import { Tap } from "@/Tap";
import { providers } from "@/shared/providers";
import { RawHeaders } from "@mercuryworkshop/proxy-transports";
import {
	Error,
	Performance_now,
	Object_getOwnPropertyDescriptor,
	Object_keys,
	TextDecoder_decode,
	TextEncoder_encode,
	Array_indexOf,
	Array_push,
	Array_splice,
	String_charCodeAt,
	String_slice,
	String_startsWith,
	String_substring,
	String_toLowerCase,
	String_trim,
	_URL,
	_WeakSet,
} from "@/shared/snapshot";
import { flagEnabled } from "..";
import {
	getScriptBlockTypeString,
	isModuleScriptType,
	isScriptType,
} from "@/shared/mime";

export type ForeignContext = "svg" | "math" | "html";

/**
 * Where a script element's original source is kept, in base64.
 *
 * Under the prefix every internal attribute shares, so it is hidden like the
 * rest - but not under the `scramjet-attr-` a mirror is named with. As
 * `scramjet-attr-script-source-src` it was also the mirror of a page's own
 * `script-source-src` attribute, and every lookup of that name found the
 * source instead.
 */
export const SCRIPT_SOURCE_ATTRIBUTE = scriptSourceAttribute;

// Initialized on first rewrite because htmlRules imports rewriteHtml from this
// module. Keep rule order, but avoid enumerating every rule for every element.
let ruleAttributeNames: string[][] | undefined;
function getRuleAttributeNames(): string[][] {
	if (ruleAttributeNames) return ruleAttributeNames;
	const all: string[][] = [];
	for (let i = 0; i < htmlRules.length; i++) {
		const names = Object_keys(htmlRules[i]);
		const attributes: string[] = [];
		for (let j = 0; j < names.length; j++) {
			if (names[j] !== "fn") attributes[attributes.length] = names[j];
		}
		all[i] = attributes;
	}
	ruleAttributeNames = all;
	return all;
}

/**
 * Put `to` where `from` is in an element's attribute list.
 *
 * An attribute a rule removes leaves its mirror to represent it, and the page
 * reads the list back in the order the parser gave it - so the mirror takes
 * the removed attribute's place rather than joining the end.
 */
function replaceAttribute(
	attribs: Record<string, string>,
	from: string,
	to: string,
	value: string,
) {
	const keys = Object_keys(attribs);
	const values: string[] = [];
	for (let i = 0; i < keys.length; i++) {
		values[i] = attribs[keys[i]];
		delete attribs[keys[i]];
	}
	for (let i = 0; i < keys.length; i++) {
		if (keys[i] === from) attribs[to] = value;
		else if (keys[i] !== to) attribs[keys[i]] = values[i];
	}
}

export type HtmlContext = {
	/**
	 * Whether rewritten attributes keep their source in a mirror, and scripts
	 * theirs, for the full client's views of the page's own values. A runtime
	 * that leaves the page its real DOM turns it off. Default true
	 */
	originalAttributes?: boolean;
	// should we inject scramjet scripts at the top of the document?
	loadScripts: boolean;
	// did the document come from the service worker, or from document.write/innerHTML?
	inline: boolean;
	// for worker originating documents, the source URL, otherwise the url of the page that triggered the rewrite
	source: string;
	// for api originating documents, the name of the api that triggered the rewrite
	apisource?: string;
	// response headers for worker originating documents
	headers?: RawHeaders;
	foreignContext?: ForeignContext;
	// XML MIME types use the XML tokenizer and serializer, while sharing the
	// attribute rewriting rules with HTML documents.
	xmlMode?: boolean;
	// `DOMParser`'s HTML parser has scripting disabled, which changes how it
	// treats `noscript` content.
	scriptingEnabled?: boolean;
	/**
	 * document.referrer for the document being rewritten, when it is one the
	 * proxy served. Documents it never saw, like srcdoc, have none.
	 */
	referrer?: string;
	/**
	 * The content security policy this response gets in realm mode. The scripts
	 * the rewriter stubs or injects carry its nonce, and it lists the hashes of
	 * the event handler stubs, so the browser refuses any script the rewriter
	 * did not account for.
	 */
	policy?: DocumentPolicy;
	/**
	 * Markup parsed as a fragment (`innerHTML`, `createContextualFragment`,
	 * shadow roots): inert until inserted, so it never gets the document's nonce.
	 */
	fragment?: boolean;
	/**
	 * Markup parsed into a new, disconnected document (`DOMParser`,
	 * `Document.parseHTMLUnsafe`): scripts there never run, so no nonce is stamped.
	 */
	newDocument?: boolean;
};

/**
 * The nonce the scripts this markup keeps must carry for the browser to run
 * them, or undefined when none should. A response gets its own policy and
 * nonce. Markup the client rewrites after load uses the document's, but only
 * where the browser can run its scripts: fragments and documents parsed apart
 * from the page never run theirs, and stamping them would put the nonce in
 * markup the page can read back.
 */
function markupNonce(
	context: ScramjetContext,
	htmlcontext: HtmlContext,
): string | undefined {
	if (htmlcontext.policy) return htmlcontext.policy.nonce;
	if (htmlcontext.fragment === true || htmlcontext.newDocument === true) {
		return undefined;
	}
	return context.nonce;
}

/** Whether a rewritten script src points back at the proxy, whose answer for a script is a stub */
function isProxiedSrc(src: string, context: ScramjetContext): boolean {
	if (context.codec) return context.codec.decode(src) !== null;
	return String_startsWith(src, context.prefix.href);
}

/** Whether `rel`, an ASCII-whitespace-separated token list, holds `token` */
function hasRelToken(rel: string, token: string): boolean {
	const lower = String_toLowerCase(rel);
	let start = 0;
	for (let i = 0; i <= lower.length; i++) {
		const c = i < lower.length ? String_charCodeAt(lower, i) : 0x20;
		if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d) {
			if (i > start && String_substring(lower, start, i) === token) return true;
			start = i + 1;
		}
	}
	return false;
}

/** Whether a link element preloads a script, as a module or as a classic one */
function isScriptPreloadLink(attribs: Record<string, string>): boolean {
	const rel = attribs.rel ?? "";
	if (hasRelToken(rel, "modulepreload")) return true;
	return (
		hasRelToken(rel, "preload") &&
		String_toLowerCase(attribs.as ?? "") === "script"
	);
}

/**
 * The text a script or style element holds, the way a browser counts it: the
 * data of its Text children, in order. A comment or element between them is not
 * part of it, so the first child cannot stand for the whole (an SVG script can
 * start with a comment).
 */
function elementText(node: Element | CDATA): string {
	let text = "";
	for (let i = 0; i < node.children.length; i++) {
		const child = node.children[i];
		if (child.type === ElementType.Text) text += child.data;
		else if (child.type === ElementType.CDATA) text += elementText(child);
	}
	return text;
}

function elementHasText(node: Element): boolean {
	for (let i = 0; i < node.children.length; i++) {
		const child = node.children[i];
		if (child.type === ElementType.Text || child.type === ElementType.CDATA) {
			return true;
		}
	}
	return false;
}

/**
 * Makes `text` the only text the element holds, in the place its first text
 * was. Text left beside it would run or apply as the page wrote it, past the
 * rewrite and, for a script, under the nonce the rewritten text earns. Comments
 * and elements between the text stay where they were.
 */
function setElementText(node: Element, text: string) {
	const replacement = new Text(text);
	replacement.parent = node;
	const kept: ChildNode[] = [];
	let placed = false;
	for (let i = 0; i < node.children.length; i++) {
		const child = node.children[i];
		if (child.type === ElementType.Text || child.type === ElementType.CDATA) {
			if (!placed) {
				Array_push(kept, replacement);
				placed = true;
			}
			continue;
		}
		Array_push(kept, child);
	}
	Array_splice(node.children, 0, node.children.length);
	for (let i = 0; i < kept.length; i++) {
		Array_push(node.children, kept[i]);
	}
}

export class IncrementalHtmlRewriter {
	private readonly builder = new DomBuilder();
	private readonly parser: Parser;
	/** Per child of the root, by index: how much of its output went out. */
	private readonly emittedLengths: NullArray<number> = nullArray();
	/** Per child of the root, by index: its rewrite, once it is complete. */
	private readonly rewrittenNodes: NullArray<string> = nullArray();
	private ended = false;

	constructor(
		private readonly context: ScramjetContext,
		private readonly meta: URLMeta,
		private readonly htmlcontext: HtmlContext,
	) {
		if (htmlcontext.policy) htmlcontext.policy.rewritten = true;
		this.parser = new Parser(this.builder, {
			startingForeignContext: htmlcontext.foreignContext,
			xmlMode: htmlcontext.xmlMode,
		});
	}

	write(html: string) {
		if (this.ended) {
			throw new Error("IncrementalHtmlRewriter stream already ended");
		}

		this.parser.write(html);

		return this.flush();
	}

	end(html = "") {
		if (this.ended) {
			return "";
		}

		if (html) {
			this.parser.write(html);
		}

		this.parser.end();
		this.ended = true;

		return this.flush();
	}

	private flush() {
		const { children } = this.builder.root;
		let output = "";

		for (let index = 0; index < children.length; index++) {
			const rewritten = this.getAvailableOutput(children, index);
			if (rewritten === null) {
				break;
			}

			const emittedLength = this.emittedLengths[index] ?? 0;
			if (rewritten.length > emittedLength) {
				output += String_slice(rewritten, emittedLength);
				this.emittedLengths[index] = rewritten.length;
			}
		}

		return output;
	}

	private getAvailableOutput(children: NullArray<ChildNode>, index: number) {
		const node = children[index];
		if (node.type !== ElementType.Tag) {
			return render(node);
		}

		// Only the last child of the root can still be open: anything after it
		// was added once the parser was back at the top level.
		if (index === children.length - 1 && this.builder.openElements > 0) {
			return null;
		}

		let rewritten = this.rewrittenNodes[index];
		if (rewritten === undefined) {
			rewritten = rewriteHtmlInner(
				node,
				this.context,
				this.meta,
				this.htmlcontext,
			);
			this.rewrittenNodes[index] = rewritten;
		}

		return rewritten;
	}
}

/** ASCII whitespace, which the parser skips ahead of the doctype. */
function isParserWhitespace(data: string): boolean {
	for (let i = 0; i < data.length; i++) {
		const c = data[i];
		if (c !== " " && c !== "\t" && c !== "\n" && c !== "\f" && c !== "\r") {
			return false;
		}
	}

	return true;
}

function rewriteHtmlInner(
	html: string | ChildNode,
	context: ScramjetContext,
	meta: URLMeta,
	htmlcontext: HtmlContext,
) {
	if (typeof html !== "string") {
		html = render(html);
	}
	if (htmlcontext.policy) htmlcontext.policy.rewritten = true;

	const root = parseDocument(html, {
		startingForeignContext: htmlcontext.foreignContext,
		xmlMode: htmlcontext.xmlMode,
		scriptingEnabled: htmlcontext.scriptingEnabled,
	});

	Tap.dispatch(
		context.hooks!.rewriter.html.pre,
		{
			root,
			handler: { root },
			meta,
			htmlcontext,
			origHtml: html,
		},
		undefined,
	);
	traverseParsedHtml(
		root,
		context,
		meta,
		htmlcontext,
		htmlcontext.originalAttributes !== false,
		false,
	);

	let htmlRoot: Element | undefined;
	let headElement: Element | undefined;
	let bodyElement: Element | undefined;

	function detectQuirks() {
		for (let index = 0; index < root.children.length; index++) {
			const child = root.children[index];
			if (
				child.type === ElementType.Directive ||
				child.type === ElementType.Comment ||
				child.type === ElementType.Text
			) {
				continue;
			}

			if (child.type === ElementType.Tag && child.name === "html") {
				htmlRoot = child;
			} else {
				// there's a child of the root that isn't an html element or a doctype/comment/text
				return true;
			}
		}

		if (!htmlRoot) return true; // no html tag or it's somewhere else other than first child

		for (let index = 0; index < htmlRoot.children.length; index++) {
			const child = htmlRoot.children[index];
			if (
				child.type === ElementType.Directive ||
				child.type === ElementType.Comment ||
				child.type === ElementType.Text
			) {
				continue;
			}

			if (child.type === ElementType.Tag && child.name === "head") {
				if (bodyElement) {
					// head comes after body
					return true;
				}
				headElement = child;
			} else if (child.type === ElementType.Tag && child.name === "body") {
				bodyElement = child;
			} else {
				// there's a child of html that isn't head or body
				// fine if head already exists, bad if it doesn't
				if (!headElement) {
					return true;
				}
			}
		}

		return false;
	}

	const isQuirky = detectQuirks();

	if (htmlcontext.loadScripts) {
		const injectedNonce = markupNonce(context, htmlcontext);
		const isXml = htmlcontext.xmlMode === true;
		const script = (src: string) =>
			new Element("script", {
				...(isXml ? { xmlns: "http://www.w3.org/1999/xhtml" } : {}),
				src,
				[injectedAttribute]: "true",
				...(injectedNonce === undefined ? {} : { nonce: injectedNonce }),
			});
		const injectScripts = context.interface.getInjectScripts(
			meta,
			root,
			htmlcontext,
			script,
			(source) => rewriteInjectedJs(source, "document", context, meta),
		);

		if (isXml) {
			// In XML/XHTML/SVG documents, elements cannot be inserted beside the
			// root element without causing a well-formedness error. Inject inside
			// <head> if XHTML has one, else first inside the root element itself.
			for (let i = 0; i < injectScripts.length; i++) {
				const s = injectScripts[i];
				if (s.type === ElementType.Tag && !s.attribs.xmlns) {
					s.attribs.xmlns = "http://www.w3.org/1999/xhtml";
				}
			}
			const xmlRoot = root.children.find(
				(c): c is Element => c.type === ElementType.Tag,
			);
			if (headElement) {
				headElement.prepend(injectScripts);
			} else if (xmlRoot) {
				xmlRoot.prepend(injectScripts);
			}
		} else if (isQuirky) {
			dbg.warn(
				`detected quirky document structure parsing @ ${meta.origin.href}!`,
			);
			// Weird document structure could get page scripts loaded before our
			// inject scripts, so they go as early as possible -- but AFTER the
			// doctype.
			//
			// "Position 0" put them in front of it, and that is what made the
			// document quirky. In the "initial" insertion mode a DOCTYPE token
			// is consumed normally, but a start tag falls to "Anything else",
			// which sets the Document to quirks mode before reprocessing it
			// (HTML Standard 13.2.6.4.1). A <script> ahead of the DOCTYPE
			// therefore guarantees BackCompat, and the detector caused the
			// condition it is named for -- taking compatMode and every layout
			// metric derived from it (clientHeight, scrollHeight) with it.
			//
			// A comment token in that mode is just inserted and the mode does
			// not change, so leading comments are legal ahead of the doctype and
			// are skipped too. The scripts land at the first position that is
			// still ahead of anything the page can run.
			let at = 0;
			while (at < root.children.length) {
				const node = root.children[at];
				if (
					node.type === ElementType.Directive ||
					node.type === ElementType.Comment ||
					// whitespace ahead of the doctype is dropped by the parser,
					// and a template engine's leading newline is everywhere
					(node.type === ElementType.Text && isParserWhitespace(node.data))
				) {
					at++;
					continue;
				}
				break;
			}
			root.insertAt(at, injectScripts);
		} else {
			if (!headElement) {
				headElement = new Element("head", {});
				htmlRoot.prepend([headElement]);
			}

			headElement.prepend(injectScripts);
		}
	}

	const props: typeof context.hooks.rewriter.html.post.props = {};
	Tap.dispatch(
		context.hooks!.rewriter.html.post,
		{
			root,
			handler: { root },
			meta,
			htmlcontext,
			origHtml: html,
		},
		props,
	);

	if (props.setRawHtml !== undefined) {
		return props.setRawHtml;
	}

	return render(
		root,
		htmlcontext.xmlMode,
		htmlcontext.scriptingEnabled ?? true,
	);
}

export function rewriteHtml(
	html: string,
	context: ScramjetContext,
	meta: URLMeta,
	htmlcontext: HtmlContext,
) {
	const before = Performance_now();
	const ret = rewriteHtmlInner(html, context, meta, htmlcontext);
	if (flagEnabled("rewriterLogs", context)) {
		dbg.time(meta, before, "html rewrite");
	}

	return ret;
}

/**
 * Undo {@link rewriteHtml} over a serialization.
 *
 * `context` is what lets a style element's text be un-rewritten; without it the
 * markup comes back with the rewritten stylesheet still in it, which is a
 * difference the page can see in `innerHTML`. Every client call passes one.
 */
export function unrewriteHtml(
	html: string,
	foreignContext?: ForeignContext,
	context?: ScramjetContext,
	scriptingEnabled = true,
	xmlMode = false,
) {
	const root = parseDocument(html, {
		startingForeignContext: foreignContext,
		scriptingEnabled,
		xmlMode,
	});

	function traverse(node: AnyNode) {
		if (node.type === ElementType.Tag) {
			const { attribs } = node;
			// A nonce on an element the page never gave one is the document's own,
			// which the page must not read back
			if (!(internalMirrorAttribute("nonce") in attribs)) delete attribs.nonce;
			const keys = Object_keys(attribs);
			for (let index = 0; index < keys.length; index++) {
				const key = keys[index];
				const lower = String_toLowerCase(key);
				if (lower === SCRIPT_SOURCE_ATTRIBUTE) {
					for (let i = 0; i < node.children.length; i++) {
						const child = node.children[i];
						if (child.type === ElementType.Text) {
							child.data = base64Decode(attribs[key]);
							break;
						}
					}
					delete attribs[key];
					continue;
				}

				// The marker put on a script the rewriter injected. It is not a
				// mirror, so the prefix branch below never sees it: it does not
				// start with `scramjet-attr-`. No browser has an attribute by
				// that name and nothing outside scramjet should read it, but it
				// survived into the serialised output, where anything
				// fingerprinting an element by its attribute names can see it.
				if (lower === injectedAttribute && node.name === "script") {
					delete attribs[key];
					continue;
				}

				const originalName = logicalMirrorAttribute(key);
				if (originalName !== null) {
					attribs[originalName] = attribs[key];
					delete attribs[key];
				}
			}

			// a style element has no mirror to restore from - the stylesheet is
			// recovered by running the rewrite backwards across every text/CDATA child
			if (context && node.name === "style") {
				const unrewriteStyleChildren = (parent: Element | CDATA) => {
					for (let i = 0; i < parent.children.length; i++) {
						const c = parent.children[i];
						if (c.type === ElementType.Text) {
							c.data = unrewriteCss(c.data, context);
						} else if (c.type === ElementType.CDATA) {
							unrewriteStyleChildren(c);
						}
					}
				};
				unrewriteStyleChildren(node);
			}
		}

		if ("children" in node) {
			for (let index = 0; index < node.children.length; index++) {
				traverse(node.children[index]);
			}
		}
	}

	traverse(root);

	return render(root, xmlMode, scriptingEnabled);
}

/**
 * The metas whose base URL a base element has already set.
 *
 * https://html.spec.whatwg.org/multipage/urls-and-fetching.html#document-base-url -
 * only the *first* base element with an href sets it; any later one is
 * ignored.
 */
const basedMetas = new _WeakSet<URLMeta>();

/**
 * https://html.spec.whatwg.org/multipage/semantics.html#set-the-frozen-base-url -
 * the href parsed against the document's fallback base URL, which one the
 * browser ignores leaves in place (see `frozenBaseUrl`).
 *
 * Only a meta whose `base` is a plain value adopts it: that is the service
 * worker's, describing the whole document being parsed. The client's is a
 * getter reading the live document, which is where the base element is going
 * - so it already answers for it once it lands, and has no setter to call.
 */
function adoptBaseElement(href: string, meta: URLMeta) {
	if (basedMetas.has(meta)) return;

	const desc = Object_getOwnPropertyDescriptor(meta, "base");
	if (!desc || !desc.writable) return;

	// one the browser ignores still counts as the first, and the ones after
	// it are ignored all the same
	basedMetas.add(meta);

	const base = frozenBaseUrl(href, meta.fallbackBase ?? meta.origin);
	if (base) meta.base = base;
}

function traverseParsedHtml(
	node: AnyNode,
	context: ScramjetContext,
	meta: URLMeta,
	htmlcontext: HtmlContext,
	mirrors = true,
	inTemplate = false,
): AnyNode {
	const htmlHooks = context.hooks?.rewriter.html;
	if (node.type !== ElementType.Tag) {
		if (htmlHooks && node.type === ElementType.Text) {
			const parent = node.parent;
			const props = { text: node.data };
			Tap.dispatchSync(
				htmlHooks.text,
				{
					parent:
						parent && parent.type === ElementType.Tag
							? (parent as Element)
							: null,
					meta,
				},
				props,
			);
			node.data = props.text;
		}
		if ("children" in node) {
			traverseChildren(node, context, meta, htmlcontext, mirrors, inTemplate);
		}

		return node;
	}

	const { attribs } = node;
	const ruleAttributeNames = getRuleAttributeNames();

	if (!inTemplate && node.name === "base" && attribs.href !== undefined) {
		adoptBaseElement(attribs.href, meta);
	}

	// A document inside this one (srcdoc) is under the same policy, so its
	// scripts take the same nonce
	const policyNonce = htmlcontext.policy?.nonce;
	const ruleContext =
		policyNonce !== undefined && policyNonce !== context.nonce
			? { ...context, nonce: policyNonce }
			: context;

	for (let ruleIndex = 0; ruleIndex < htmlRules.length; ruleIndex++) {
		const rule = htmlRules[ruleIndex];
		const ruleKeys = ruleAttributeNames[ruleIndex];
		for (let keyIndex = 0; keyIndex < ruleKeys.length; keyIndex++) {
			const attr = ruleKeys[keyIndex];
			// Most elements do not carry any attribute a given rule handles.
			if (attribs[attr] === undefined) continue;
			const sel = rule[attr];
			if (typeof sel === "function") continue;

			if (sel === "*" || Array_indexOf(sel, node.name) !== -1) {
				const value = attribs[attr];
				const v = rule.fn(
					value,
					ruleContext,
					meta,
					(name) => attribs[name] || null,
				);

				if (v === null) {
					if (mirrors)
						replaceAttribute(
							attribs,
							attr,
							internalMirrorAttribute(attr),
							value,
						);
					else delete attribs[attr];
				} else {
					attribs[attr] = v;
					if (mirrors) attribs[internalMirrorAttribute(attr)] = value;
				}
			}
		}
	}
	// without the script rewriter, script text stays as the page wrote it
	const rewriteJs = scriptTextRewriter(context);
	const realm = flagEnabled("realmExecution", context);
	const attrKeys = rewriteJs ? Object_keys(attribs) : [];
	for (let index = 0; index < attrKeys.length; index++) {
		const attr = attrKeys[index];
		if (isEventHandlerAttribute(attr)) {
			const value = attribs[attr];
			// A handler stub holds no source, so the realm reads it back from here
			if (mirrors || realm) attribs[internalMirrorAttribute(attr)] = value;
			try {
				attribs[attr] = rewriteJs!(
					value,
					`(inline ${attr} on element)`,
					context,
					meta,
					false,
					true,
					eventHandlerPrelude(context, node.name, attr),
				) as string;
			} catch (err) {
				if (isOxcParsePanic(err)) attribs[attr] = SYNTAX_ERROR_STUB;
				else throw err;
			}
		}
	}

	if (node.name === "style" && elementHasText(node)) {
		setElementText(node, rewriteCss(elementText(node), context, meta));
	}

	if (
		node.name === "script" &&
		attribs.type !== undefined &&
		String_toLowerCase(attribs.type) === "importmap" &&
		elementHasText(node)
	) {
		const json = elementText(node);
		// the page reads its own map back, and the client resolves `import()`
		// against it - both from the source, not the rewritten map
		if (mirrors)
			attribs[SCRIPT_SOURCE_ATTRIBUTE] = bytesToBase64(
				TextEncoder_encode(json),
			);
		try {
			setElementText(node, rewriteImportMap(json, context, meta));
			// An import map is script as far as the browser's policy goes
			const mapNonce = inTemplate
				? undefined
				: markupNonce(context, htmlcontext);
			if (mapNonce !== undefined) attribs.nonce = mapNonce;
		} catch (e) {
			dbg.error("Failed to parse importmap JSON:", e);
		}
	}
	if (rewriteJs && node.name === "script" && elementHasText(node)) {
		const scriptBlockType = getScriptBlockTypeString(
			"type" in attribs ? attribs.type : undefined,
			"language" in attribs ? attribs.language : undefined,
			"type" in attribs,
			"language" in attribs,
		);
		if (isScriptType(scriptBlockType)) {
			const js = elementText(node);
			const module = isModuleScriptType(scriptBlockType);
			if (mirrors)
				attribs[SCRIPT_SOURCE_ATTRIBUTE] = bytesToBase64(
					TextEncoder_encode(js),
				);
			let rewritten: string | Uint8Array;
			try {
				rewritten = rewriteJs(
					js,
					"(inline script element)",
					context,
					meta,
					module,
				);
			} catch (err) {
				if (isOxcParsePanic(err)) rewritten = SYNTAX_ERROR_STUB;
				else throw err;
			}
			setElementText(
				node,
				typeof rewritten === "string"
					? rewritten
					: TextDecoder_decode(rewritten),
			);
			// Only a script this function accounted for carries the nonce, so one it
			// misread is refused by the browser
			const inlineNonce = inTemplate
				? undefined
				: markupNonce(context, htmlcontext);
			if (inlineNonce !== undefined) attribs.nonce = inlineNonce;
		}
	}

	// Inert template content is not run where it is. A script there that held the
	// nonce would admit whatever text the page gave it after cloning it into the
	// document, and the nonce would be readable from the template's attributes,
	// which are not hidden while the content is detached. It is stubbed, and the
	// client gives it the nonce when the page inserts it.
	const externalNonce = inTemplate
		? undefined
		: markupNonce(context, htmlcontext);
	if (externalNonce !== undefined && node.name === "script") {
		const scriptUrl = attribs.src ?? attribs.href ?? attribs["xlink:href"];
		if (
			scriptUrl !== undefined &&
			isScriptType(
				getScriptBlockTypeString(
					"type" in attribs ? attribs.type : undefined,
					"language" in attribs ? attribs.language : undefined,
					"type" in attribs,
					"language" in attribs,
				),
			) &&
			isProxiedSrc(scriptUrl, context)
		) {
			// The response for this src is a stub, so the script may run. A src that
			// did not go through the proxy would load the page's own script as it is
			attribs.nonce = externalNonce;
		}
	}

	// A link that preloads a script is held to the script policy too. The
	// response for it is a stub, which runs nothing, so the link carries the
	// nonce when its href went through the proxy
	if (
		externalNonce !== undefined &&
		node.name === "link" &&
		attribs.href !== undefined &&
		isScriptPreloadLink(attribs) &&
		isProxiedSrc(attribs.href, context)
	) {
		attribs.nonce = externalNonce;
	}

	// plugins see an element once scramjet has rewritten it, before its children
	if (htmlHooks)
		Tap.dispatchSync(htmlHooks.element, { element: node, meta }, {});

	// Declarative Shadow DOM (<template shadowrootmode="open|closed">) is
	// active during parse (not inert template content), so its scripts need
	// the document's realm CSP nonce. Any other shadowrootmode value stays inert.
	const shadowMode =
		node.name === "template" && attribs.shadowrootmode !== undefined
			? String_toLowerCase(attribs.shadowrootmode)
			: "";
	const entersInertTemplate =
		node.name === "template" &&
		shadowMode !== "open" &&
		shadowMode !== "closed";

	traverseChildren(
		node,
		context,
		meta,
		htmlcontext,
		mirrors,
		inTemplate || entersInertTemplate,
	);

	return node;
}

function traverseChildren(
	node: Document | Element | CDATA,
	context: ScramjetContext,
	meta: URLMeta,
	htmlcontext: HtmlContext,
	mirrors: boolean,
	inTemplate: boolean,
) {
	for (let index = 0; index < node.children.length; index++) {
		const child = node.children[index];
		const rewritten = traverseParsedHtml(
			child,
			context,
			meta,
			htmlcontext,
			mirrors,
			inTemplate,
		);
		if (rewritten !== child) node.replaceChild(index, rewritten as ChildNode);
	}
}

/**
 * https://html.spec.whatwg.org/multipage/images.html#parse-a-srcset-attribute
 *
 * A candidate's URL runs to the next whitespace, commas and all - CDN image
 * URLs carry them (`…_SX300,QL70_.jpg 2x`) - and its descriptors run to the
 * next comma outside parentheses. Splitting on commas cut such URLs apart.
 */
export function rewriteSrcset(
	srcset: string,
	context: ScramjetContext,
	meta: URLMeta,
) {
	const isSpace = (c: string) =>
		c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";
	const out: string[] = [];
	const n = srcset.length;
	let i = 0;
	while (i < n) {
		while (i < n && (isSpace(srcset[i]) || srcset[i] === ",")) i++;
		if (i >= n) break;

		const start = i;
		while (i < n && !isSpace(srcset[i])) i++;
		let url = String_slice(srcset, start, i);
		let descriptors = "";

		if (url[url.length - 1] === ",") {
			// a URL ending in commas has no descriptors, and the commas end it
			let end = url.length;
			while (end > 0 && url[end - 1] === ",") end--;
			url = String_slice(url, 0, end);
		} else {
			const from = i;
			let depth = 0;
			while (i < n) {
				const c = srcset[i];
				if (c === "(") depth++;
				else if (c === ")") depth--;
				else if (c === "," && depth <= 0) break;
				i++;
			}
			descriptors = String_trim(String_slice(srcset, from, i));
			i++;
		}

		const rewritten = rewriteUrl(url, context, meta);
		out[out.length] = descriptors ? rewritten + " " + descriptors : rewritten;
	}

	return out.join(", ");
}

/**
 * The event handler content attributes, which carry javascript rather than a
 * value. Exported because the client's attribute layer has to rewrite the same
 * set when a page writes one through `setAttribute` - a name that is rewritten
 * at parse time and not at run time is a hole, not an optimisation.
 */
/**
 * The window's handlers for the events a listener is handed a stand-in for
 * (see `client/shared/event.ts`): the only content attributes a trusted one
 * of them ever reaches, and only on these elements, which hold the window's
 * handlers.
 */
const standInHandlers = ["onmessage", "onhashchange", "onstorage"];
const windowHandlerElements = ["body", "frameset"];

/**
 * What an event handler content attribute's body runs first, so that its
 * `event` is the same stand-in a listener would have been handed - or
 * nothing at all when a listener would never have seen it.
 *
 * The browser compiles the attribute as a function of `event` and calls it
 * with the real event itself, past every listener wrapper scramjet has. So
 * the stand-in has to be made from inside: `event` is rebound to it before a
 * line of the page's code runs. The function answers itself for an event to
 * drop, since a falsy value is one a handler can be given. Only on the
 * elements where it is `event`: an SVG element's handler calls it `evt`, and
 * an assignment there would replace `window.event`.
 */
export function eventHandlerPrelude(
	context: ScramjetContext,
	element: string,
	attribute: string,
): string {
	if (
		Array_indexOf(windowHandlerElements, element) === -1 ||
		Array_indexOf(standInHandlers, attribute) === -1
	) {
		return "";
	}

	const standin = context.config.globals.standinfn;

	return `if((event=${standin}(event))===${standin})return;`;
}

/** Whether a lowercase attribute name is an event handler content attribute */
export function isEventHandlerAttribute(name: string): boolean {
	const isHandler = providers().isEventHandlerAttribute;
	if (isHandler) return isHandler(name);
	return (
		name[0] === "o" &&
		name[1] === "n" &&
		Array_indexOf(eventAttributes, name) !== -1
	);
}

export const eventAttributes = [
	"onbeforexrselect",
	"onabort",
	"onbeforeinput",
	"onbeforematch",
	"onbeforetoggle",
	"onblur",
	"oncancel",
	"oncanplay",
	"oncanplaythrough",
	"onchange",
	"onclick",
	"onclose",
	"oncontentvisibilityautostatechange",
	"oncontextlost",
	"oncontextmenu",
	"oncontextrestored",
	"oncuechange",
	"ondblclick",
	"ondrag",
	"ondragend",
	"ondragenter",
	"ondragleave",
	"ondragover",
	"ondragstart",
	"ondrop",
	"ondurationchange",
	"onemptied",
	"onended",
	"onerror",
	"onfocus",
	"onformdata",
	"oninput",
	"oninvalid",
	"onkeydown",
	"onkeypress",
	"onkeyup",
	"onload",
	"onloadeddata",
	"onloadedmetadata",
	"onloadstart",
	"onmousedown",
	"onmouseenter",
	"onmouseleave",
	"onmousemove",
	"onmouseout",
	"onmouseover",
	"onmouseup",
	"onmousewheel",
	"onpause",
	"onplay",
	"onplaying",
	"onprogress",
	"onratechange",
	"onreset",
	"onresize",
	"onscroll",
	"onsecuritypolicyviolation",
	"onseeked",
	"onseeking",
	"onselect",
	"onslotchange",
	"onstalled",
	"onsubmit",
	"onsuspend",
	"ontimeupdate",
	"ontoggle",
	"onvolumechange",
	"onwaiting",
	"onwebkitanimationend",
	"onwebkitanimationiteration",
	"onwebkitanimationstart",
	"onwebkittransitionend",
	"onwheel",
	"onauxclick",
	"ongotpointercapture",
	"onlostpointercapture",
	"onpointerdown",
	"onpointermove",
	"onpointerrawupdate",
	"onpointerup",
	"onpointercancel",
	"onpointerover",
	"onpointerout",
	"onpointerenter",
	"onpointerleave",
	"onselectstart",
	"onselectionchange",
	"onanimationend",
	"onanimationiteration",
	"onanimationstart",
	"ontransitionrun",
	"ontransitionstart",
	"ontransitionend",
	"ontransitioncancel",
	"oncopy",
	"oncut",
	"onpaste",
	"onscrollend",
	"onscrollsnapchange",
	"onscrollsnapchanging",
	"onanimationcancel",
	"onbeforecopy",
	"onbeforecut",
	"onbeforepaste",
	"oncommand",
	// SVG SMIL animation & touch & fullscreen event handlers
	"onbegin",
	"onend",
	"onrepeat",
	"ontouchstart",
	"ontouchmove",
	"ontouchend",
	"ontouchcancel",
	"onfullscreenchange",
	"onfullscreenerror",
	// https://html.spec.whatwg.org/multipage/webappapis.html#windoweventhandlers -
	// on a body or frameset they are the window's handlers, and run like any
	// other
	"onafterprint",
	"onbeforeprint",
	"onbeforeunload",
	"onhashchange",
	"onlanguagechange",
	"onmessage",
	"onmessageerror",
	"onoffline",
	"ononline",
	"onpagehide",
	"onpagereveal",
	"onpageshow",
	"onpageswap",
	"onpopstate",
	"onrejectionhandled",
	"onstorage",
	"onunhandledrejection",
	"onunload",
];
