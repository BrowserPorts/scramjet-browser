import { IncrementalHtmlRewriter, rewriteHtml } from "@rewriters/html";
import { rewriteBlob } from "@rewriters/url";
import { ScramjetClient } from "@client/index";
import {
	Array_join,
	Reflect_apply,
	String,
	String_endsWith,
	String_startsWith,
	String_toLowerCase,
	_URL,
} from "@/shared/snapshot";
import { SCRAMJETCLIENT } from "@/symbols";
import { getClient } from "@client/clients";
import { trustedString } from "@client/trustedtypes";
import { openWindowSteps } from "@client/helpers";
import { isCrossOriginTargetUrl, wrapWindowFor } from "@client/crossorigin";
import { Arguments, Returns, Type } from "@client/webidl";
import { rewriteAttributeSelectors } from "@client/selectors";
import { resetUncontrolledDocument } from "@client/uncontrolled";

export default function (client: ScramjetClient, self: Self) {
	const nativeGlobal = new client.native.window(self);

	function resetDocumentWriter(document: Document) {
		client.box.writeRewriters.delete(document);
	}

	// The client of the frame a document belongs to, which is another frame's when
	// a page writes into the document of a frame it holds. Its address, its base
	// and its nonce are what the markup written is rewritten against.
	const ownerOf = (document: Document): ScramjetClient =>
		client.box.documents.get(document) ?? client;

	function getDocumentWriter(document: Document) {
		let writer = client.box.writeRewriters.get(document);
		if (!writer) {
			const owner = ownerOf(document);
			writer = new IncrementalHtmlRewriter(owner.context, owner.meta, {
				loadScripts: false,
				inline: true,
				source: owner.url.href,
				apisource: "Document.prototype.write",
			});
			client.box.writeRewriters.set(document, writer);
		}

		return writer;
	}

	// https://html.spec.whatwg.org/multipage/dynamic-markup-insertion.html
	client.Intercept(
		class extends Document {
			@Arguments(
				"optional USVString",
				"optional DOMString",
				"optional DOMString",
			)
			@Returns("Document")
			open(...args: any[]): any {
				// a 3 argument document.open is not the same thing as document.open at all, it instead dispatches to the open window steps
				if (args.length >= 3) {
					// the steps below never touch the receiver, so brand check now
					void super.URL;

					const opened = openWindowSteps(
						client,
						nativeGlobal.open,
						args[0],
						args[1],
						args[2],
					);

					return wrapWindowFor(
						client,
						opened,
						isCrossOriginTargetUrl(client, args[0]),
					) as unknown as Document;
				}

				resetDocumentWriter(this);

				const owner = ownerOf(this);
				const result = super.open(args[0], args[1]);
				// Opening a document erases the listeners that reach the realm, so they are
				// put back as soon as the browser has erased them.
				owner.realm?.reinstall();
				resetUncontrolledDocument(owner, this);
				return result;
			}

			@Arguments("(TrustedHTML or DOMString)...")
			@Returns("undefined")
			write(...text: any[]): void {
				const owner = ownerOf(this);
				const joined = client.realm
					? Array_join(text, "")
					: text.length === 1
						? trustedString(owner, text[0], "TrustedHTML", "Document write")
						: trustedString(
								owner,
								Array_join(text, ""),
								"TrustedHTML",
								"Document write",
							);
				const first = !client.box.writeRewriters.has(this);
				if (
					first &&
					owner.realm &&
					new client.native.Document(this).readyState !== "loading"
				) {
					// A document that is not being parsed is opened by the write, which
					// erases the listeners that reach the realm before any script stub runs
					super.open();
					owner.realm.reinstall();
				}
				super.write(getDocumentWriter(this).write(joined));
				owner.realm?.hookFramesUnder(this);
			}

			@Arguments("(TrustedHTML or DOMString)...")
			@Returns("undefined")
			writeln(...text: any[]): void {
				const owner = ownerOf(this);
				const joined = client.realm
					? Array_join(text, "")
					: text.length === 1
						? trustedString(owner, text[0], "TrustedHTML", "Document writeln")
						: trustedString(
								owner,
								Array_join(text, ""),
								"TrustedHTML",
								"Document writeln",
							);
				const first = !client.box.writeRewriters.has(this);
				if (
					first &&
					owner.realm &&
					new client.native.Document(this).readyState !== "loading"
				) {
					super.open();
					owner.realm.reinstall();
				}
				super.write(getDocumentWriter(this).write(joined + "\n"));
				owner.realm?.hookFramesUnder(this);
			}

			@Arguments("DOMString", "optional boolean", "optional DOMString")
			@Returns("boolean")
			execCommand(
				commandId: string,
				showUI?: boolean,
				value?: string,
			): boolean {
				if (String_toLowerCase(String(commandId)) !== "inserttext") {
					return super.execCommand(commandId, showUI, value);
				}

				// the receiver's selection, not this window's: a document from
				// another frame has its own. `getSelection` also brand-checks `this`
				const selection = super.getSelection();
				if (!selection || selection.rangeCount === 0) {
					return super.execCommand(commandId, showUI, value);
				}

				const range = selection.getRangeAt(0);
				const parent = range.startContainer;
				if (
					!range.collapsed ||
					new client.native.Node(parent).nodeType !== 1 ||
					client.text.kind(parent as Element) !== "script"
				) {
					return super.execCommand(commandId, showUI, value);
				}

				const children = new client.native.Node(parent).childNodes;
				const reference = children.item(range.startOffset);
				const inserted = client.text.insertText(
					parent,
					reference,
					String(value ?? ""),
				);
				selection.collapse(inserted, inserted.length);

				return true;
			}

			@Arguments()
			@Returns("undefined")
			close(): void {
				const writer = client.box.writeRewriters.get(this);

				if (!writer) return super.close();

				try {
					const remaining = writer.end();
					if (remaining) super.write(remaining);
				} finally {
					resetDocumentWriter(this);
				}

				return super.close();
			}

			@Arguments("(TrustedHTML or DOMString)", "optional SetHTMLUnsafeOptions")
			@Returns("Document")
			static parseHTMLUnsafe(html: string, options?: object): Document {
				const source = client.realm
					? String(html)
					: trustedString(
							client,
							html,
							"TrustedHTML",
							"Document parseHTMLUnsafe",
						);
				const fallback = client.fallbackBaseUrl();
				const parseMeta = {
					...client.meta,
					origin: client.meta.origin,
					base: fallback,
					fallbackBase: fallback,
				};
				const rewritten = rewriteHtml(source, client.context, parseMeta, {
					loadScripts: false,
					inline: true,
					newDocument: true,
					scriptingEnabled: false,
					source: client.url.href,
					apisource: "Document.parseHTMLUnsafe",
				});

				// Use Reflect_apply rather than page-writable Function.prototype.call
				return Reflect_apply(
					super.parseHTMLUnsafe as (h: string, o?: object) => Document,
					this,
					options === undefined ? [rewritten] : [rewritten, options],
				);
			}
		},
	);

	/**
	 * A document's URL as the site should see it. Only a URL that is actually
	 * the proxy's gets replaced - anything else the native reports (about:blank
	 * for a document with no browsing context) is already correct.
	 */
	const siteUrlFor = (url: string) => {
		if (String_startsWith(url, client.context.prefix.href)) {
			return client.unrewriteUrl(url);
		}

		// a blob URL never carries the prefix, so the check above cannot see
		// one, and the origin in it is the *proxy's*. `rewriteBlob` is the same
		// mapping `URL.createObjectURL` already applies before handing a blob
		// URL to the page, so this answers with the one the site was given
		if (String_startsWith(url, `blob:${client.context.prefix.origin}/`)) {
			return rewriteBlob(url, client.context, client.meta);
		}

		return url;
	};

	client.Intercept(
		class extends Document {
			/**
			 * https://html.spec.whatwg.org/multipage/browsers.html#dom-document-domain
			 */
			@Type("USVString")
			get domain(): string {
				void super.domain;
				const view = super.defaultView;
				if (!view) return "";

				const owner = ownerOf(this);
				const origin = owner.siteOrigin;
				if (origin === null || origin === "null") return "";

				return new _URL(origin).hostname;
			}

			@Type("USVString")
			set domain(value: string) {
				void super.domain;

				// https://html.spec.whatwg.org/multipage/browsers.html#relaxing-the-same-origin-restriction
				const origin = client.siteOrigin;

				// step 3: a document on an opaque origin cannot relax it at all,
				// whatever it was handed. Falling through to the suffix test below
				// would have compared against the opaque bucket key and put it in
				// the error message
				if (origin === null || origin === "null") {
					throw client.errors.domException("SecurityError", {
						set: "domain",
						on: "Document",
						detail: "Assignment is forbidden for sandboxed iframes.",
					});
				}

				// step 6, checked against the site's host rather than the proxy's
				const host = String_toLowerCase(new _URL(origin).hostname);
				const domain = String_toLowerCase(value);
				if (domain !== host && !String_endsWith(host, `.${domain}`)) {
					throw client.errors.domException("SecurityError", {
						set: "domain",
						on: "Document",
						detail: `'${value}' is not a suffix of '${host}'.`,
					});
				}

				// a suffix match is accepted and then dropped on the floor.
				// actually relaxing the document's origin would relax the
				// *proxy's*, which is shared by every site being proxied - one
				// site could then reach into another's documents.
				// TODO: the check above is a plain suffix test, so it accepts a
				// public suffix ("com" for "example.com") that a browser rejects.
				// only observable in whether this throws, since nothing is
				// relaxed either way
			}

			@Type("USVString")
			get documentURI(): string {
				return siteUrlFor(super.documentURI);
			}

			@Type("USVString")
			get URL(): string {
				return siteUrlFor(super.URL);
			}

			@Type("USVString")
			get referrer(): string {
				// a document with no browsing context has no referrer, whatever the
				// live one's history says
				const view = super.defaultView;
				if (!view) return "";

				// the proxy worked it out when it served the document, and the
				// document may be another frame's
				const owner: ScramjetClient | undefined =
					getClient(view) ??
					client.box.globals.get(view as Self) ??
					(view as any)[SCRAMJETCLIENT];
				const served = (owner ?? client).documentReferrer;
				if (served !== undefined) return served;

				// one it never served - an initial about:blank, a srcdoc, one that
				// was written - has the browser's, which points into the proxy
				const native = super.referrer;
				if (String_startsWith(native, client.context.prefix.href)) {
					return client.unrewriteUrl(native);
				}
				// or is only the proxy's origin, as a srcdoc's is. the document it
				// came from is the one this one inherited its origin from
				if (native === client.context.prefix.origin + "/") {
					const origin = (owner ?? client).siteOrigin;
					return origin && origin !== "null" ? origin + "/" : "";
				}

				return "";
			}
		},
	);

	client.Intercept(
		class extends Document {
			@Arguments("DOMString")
			@Returns("Element?")
			querySelector(selectors: string): Element | null {
				const result = super.querySelector(selectors);
				const rewritten = rewriteAttributeSelectors(selectors);

				return rewritten === null ? result : super.querySelector(rewritten);
			}

			@Arguments("DOMString")
			@Returns("NodeList")
			querySelectorAll(selectors: string): NodeListOf<Element> {
				const result = super.querySelectorAll(selectors);
				const rewritten = rewriteAttributeSelectors(selectors);

				return rewritten === null ? result : super.querySelectorAll(rewritten);
			}
		},
	);
}
