/**
 * Nested browsing contexts: `contentWindow`, `contentDocument` and
 * `getSVGDocument`.
 *
 * All three hand the page a window or a document belonging to another realm,
 * and every one of them is a hook point - the child has to have a client
 * installed *before* the page can reach into it, because the first thing a page
 * does with a fresh iframe is steal globals out of it.
 *
 * https://html.spec.whatwg.org/multipage/iframe-embed-object.html
 */

import { ScramjetClient } from "@client/index";
import { hasClient } from "@client/clients";
import { Arguments, Returns, Type } from "@client/webidl";
import { SCRAMJETCLIENT } from "@/symbols";
import { isCrossOriginTargetUrl, wrapWindowFor } from "@client/crossorigin";
import {
	String_charCodeAt,
	String_substring,
	String_toLowerCase,
} from "@/shared/snapshot";

export default function (client: ScramjetClient, self: Self) {
	/**
	 * The child's window, hooked on the way out.
	 *
	 * A cross-origin child - a frame pointing somewhere the proxy does not
	 * serve - throws on the `in` check, and there is nothing to install there
	 * anyway, so it is handed back as it is.
	 */
	const hook = (realwin: Window | null, frame: HTMLElement): Window | null => {
		if (!realwin) return realwin;

		try {
			// Reading `document` throws for a cross-origin window before we attempt to hook it
			void realwin.document;
			if (
				!hasClient(realwin) &&
				!client.box.globals.has(realwin as Self) &&
				(client.realm !== null || !(SCRAMJETCLIENT in realwin))
			) {
				client.init.hookSubcontext(realwin as Self, frame as HTMLIFrameElement);
			}
		} catch {
			// cross-origin, so there is no reaching into it from here
		}

		return realwin;
	};

	const isSandboxedOpaque = (frame: HTMLElement): boolean => {
		const sandbox = client.attributes.get(frame, "sandbox");
		if (sandbox === null) return false;
		const lower = String_toLowerCase(sandbox);
		let start = 0;
		for (let i = 0; i <= lower.length; i++) {
			const c = i < lower.length ? String_charCodeAt(lower, i) : 0x20;
			if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d) {
				if (
					i > start &&
					String_substring(lower, start, i) === "allow-same-origin"
				) {
					return false;
				}
				start = i + 1;
			}
		}

		return true;
	};

	const frameTargetsCrossOrigin = (
		frame: HTMLElement,
		urlAttr: "src" | "data" = "src",
	): boolean => {
		if (isSandboxedOpaque(frame)) return true;

		return isCrossOriginTargetUrl(
			client,
			client.attributes.get(frame, urlAttr),
		);
	};

	const isCrossOriginWindow = (realwin: Window): boolean => {
		const childClient = client.box.globals.get(realwin as unknown as Self);

		return !!childClient && childClient.originKey !== client.originKey;
	};

	/** The child's document, by way of its window, which is what carries the client. */
	const contentDocument = (
		realwin: Window | null,
		frame: HTMLElement,
		native: Document | null,
	): Document | null => {
		if (!hook(realwin, frame)) return native;
		if (isCrossOriginWindow(realwin!)) return null;

		try {
			return realwin!.document;
		} catch {
			return native;
		}
	};

	client.Intercept(
		class extends HTMLIFrameElement {
			@Type("WindowProxy?")
			get contentWindow(): Window | null {
				return wrapWindowFor(
					client,
					hook(super.contentWindow, this),
					frameTargetsCrossOrigin(this),
				);
			}

			@Type("Document?")
			get contentDocument(): Document | null {
				return contentDocument(
					super.contentWindow,
					this,
					super.contentDocument,
				);
			}

			@Arguments()
			@Returns("Document?")
			getSVGDocument(): Document | null {
				// the native answers whether the child is an SVG document at all; the
				// document it hands back is the raw one, so the hooked one is returned
				// in its place
				if (!super.getSVGDocument()) return null;

				// through the same steps as the `contentDocument` getter above, not
				// through `this.contentDocument`, which the page can shadow
				return contentDocument(
					super.contentWindow,
					this,
					super.contentDocument,
				);
			}
		},
	);

	client.Intercept(
		class extends HTMLObjectElement {
			@Type("WindowProxy?")
			get contentWindow(): Window | null {
				return wrapWindowFor(
					client,
					hook(super.contentWindow, this),
					frameTargetsCrossOrigin(this, "data"),
				);
			}

			@Type("Document?")
			get contentDocument(): Document | null {
				return contentDocument(
					super.contentWindow,
					this,
					super.contentDocument,
				);
			}

			@Arguments()
			@Returns("Document?")
			getSVGDocument(): Document | null {
				if (!super.getSVGDocument()) return null;

				// through the same steps as the `contentDocument` getter above, not
				// through `this.contentDocument`, which the page can shadow
				return contentDocument(
					super.contentWindow,
					this,
					super.contentDocument,
				);
			}
		},
	);

	// an embed has no contentWindow or contentDocument of its own - only the
	// SVG accessor, which reaches the same document
	client.Intercept(
		class extends HTMLEmbedElement {
			@Arguments()
			@Returns("Document?")
			getSVGDocument(): Document | null {
				const document = super.getSVGDocument();
				if (!document) return null;

				const view = document.defaultView;
				if (!view) return document;
				hook(view, this);
				if (isCrossOriginWindow(view)) return null;

				return view.document;
			}
		},
	);

	if ("HTMLFrameElement" in self) {
		client.Intercept(
			class extends HTMLFrameElement {
				@Type("WindowProxy?")
				get contentWindow(): Window | null {
					return wrapWindowFor(
						client,
						hook(super.contentWindow, this),
						frameTargetsCrossOrigin(this),
					);
				}

				@Type("Document?")
				get contentDocument(): Document | null {
					return contentDocument(
						super.contentWindow,
						this,
						super.contentDocument,
					);
				}
			},
		);
	}

	// Proactively hook newly inserted <iframe>/<frame> elements in non-realm mode
	// too so accessing `window[0]` / `frames[0]` before reading `contentWindow`
	// cannot hand back a raw unhooked `about:blank` Window.
	if (!client.realm && "MutationObserver" in self) {
		const hookElement = (node: Node) => {
			if (new client.native.Node(node).nodeType !== 1) return;
			const el = node as Element;
			const nEl = new client.native.Element(el);
			const tag = nEl.localName;
			if (tag === "iframe") {
				try {
					const win = new client.native.HTMLIFrameElement(
						el as HTMLIFrameElement,
					).contentWindow;
					if (win) hook(win, el);
				} catch {}
			} else if (tag === "frame" && "HTMLFrameElement" in self) {
				try {
					const win = new client.native.HTMLFrameElement(el as HTMLFrameElement)
						.contentWindow;
					if (win) hook(win, el);
				} catch {}
			}
			const frames = nEl.querySelectorAll("iframe, frame");
			for (let i = 0; i < frames.length; i++) {
				const f = frames[i];
				const fTag = new client.native.Element(f).localName;
				try {
					const win =
						fTag === "iframe"
							? new client.native.HTMLIFrameElement(f as HTMLIFrameElement)
									.contentWindow
							: "HTMLFrameElement" in self
								? new client.native.HTMLFrameElement(f as HTMLFrameElement)
										.contentWindow
								: null;
					if (win) hook(win, f);
				} catch {}
			}
		};
		const doc = new client.native.window(self).document;
		if (doc) {
			const observer = new self.MutationObserver((records) => {
				for (let i = 0; i < records.length; i++) {
					const added = records[i].addedNodes;
					for (let j = 0; j < added.length; j++) {
						hookElement(added[j]);
					}
				}
			});
			observer.observe(doc, { childList: true, subtree: true });
		}
	}
}
