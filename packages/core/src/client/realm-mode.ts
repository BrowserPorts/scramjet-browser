import {
	internalAttributePrefix,
	internalMirrorAttribute,
	logicalMirrorAttribute,
	messageFields,
	scriptSourceAttribute,
} from "@/runtime-identity";
import {
	getScriptBlockTypeString,
	isModuleScriptType,
	isScriptType,
} from "@/shared/mime";
import { trustedTypesPolicyName } from "@rewriters/policy";
import {
	Array_from,
	Array_push,
	Error,
	Math_random,
	Reflect_apply,
	Reflect_construct,
	Reflect_get,
	String,
	String_charCodeAt,
	String_slice,
	String_startsWith,
	String_substring,
	String_toLowerCase,
	TextEncoder_encode,
	_Set,
	_URL,
	drain,
} from "@/shared/snapshot";
import { bytesToBase64 } from "@/shared/util";
import { isEventHandlerAttribute } from "@rewriters/html";
import {
	REALM_NO_LISTENER_MESSAGE,
	type RealmScriptDetail,
	createRealmHandlerStub,
	decodeJavascriptUrlBody,
	isRealmStub,
	readRealmStubSource,
	realmDocumentEventType,
	realmScriptFor,
	unstubText,
} from "@rewriters/realm";
import { isJavascriptUrl, parserReadableUrl } from "@rewriters/javascript-url";
import type { ScramjetClient } from "@client/index";

/** What the embedder is told of a policy violation. The page is told nothing */
export interface ViolationReport {
	directive: string;
	blockedUri: string;
	sample: string;
}

const FRAME_SELECTOR = "iframe,frame,object,embed";
const FRAME_AND_SCRIPT_SELECTOR = `script,link,${FRAME_SELECTOR}`;

function hasWhitespaceToken(value: string, token: string): boolean {
	const lower = String_toLowerCase(value);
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

/**
 * What a document that runs its scripts in an embedder's realm needs from its
 * client. The browser runs a script only if the page's policy admits it, and the
 * policy admits the scripts that carry the document's nonce. This class decides
 * which scripts get it, and gives it for no longer than one operation.
 *
 * A script gets the nonce only after the client has checked that it holds a stub
 * or a src that goes through the proxy, and loses it as soon as the operation
 * that could run it returns. A nonce that stayed on the element could later
 * admit text the page put there through a path the client does not watch.
 */
export class RealmSupport {
	private readonly resetListeners = new _Set<() => void>();
	private readonly violationListeners = new _Set<
		(report: ViolationReport) => void
	>();
	/** The document's one Trusted Types policy for script, or null when the document has none */
	private scriptPolicy: { createScript(text: string): unknown } | null = null;
	/** The default policy is made once for the window, which keeps it when a navigation reuses the window */
	private defaultPolicyTaken = false;
	private installed = false;
	private customEventCtor: typeof CustomEvent | null = null;
	private nativeSetTimeout: typeof setTimeout | null = null;
	private nativeReportError: ((error: unknown) => void) | null = null;

	constructor(
		private readonly client: ScramjetClient,
		/** The event stubs dispatch, which the page must never learn */
		readonly eventType: string,
	) {}

	/** The nonce of the document's policy, or undefined when the document was sent without one */
	get nonce(): string | undefined {
		const nonce = this.client.context.nonce;
		return typeof nonce === "string" && nonce !== "" ? nonce : undefined;
	}

	isStub(text: string): boolean {
		return isRealmStub(text, this.eventType);
	}

	/** The page's own source out of one of this frame's stubs, or null for any other text */
	sourceOf(text: string): string | null {
		return readRealmStubSource(text, this.eventType);
	}

	/**
	 * A text read from the document with the page's own source in place of each stub it holds. A
	 * stub names the event type, and the page must not learn it from any text it reads.
	 */
	unstub(text: string): string {
		return unstubText(text, this.eventType);
	}

	/** The one text every event handler attribute carries */
	handlerStub(): string {
		return createRealmHandlerStub(this.eventType);
	}

	/**
	 * Takes the Trusted Types policies of this document before any page code can. The
	 * document's policy requires script text to be trusted: a script runs only if its text is
	 * what was last given through a trusted sink, so text changed through any other path, one
	 * the client hooks or one it never thought of, is refused by the browser. This policy is
	 * the only way to make a trusted script, and the document's policy allows no other
	 * name. The default policy lets every other sink take a string as it always did.
	 */
	private takePolicies(): void {
		const nonce = this.nonce;
		if (nonce === undefined) return;
		const factory = Reflect_get(this.client.global, "trustedTypes") as
			| { createPolicy(name: string, rules: object): unknown }
			| undefined;
		if (typeof factory !== "object" || factory === null) return;
		const same = (text: string) => text;
		// The default policy is asked for a TrustedScript wherever a string reaches a script
		// sink without one, and every answer other than a refusal lets that text run. It
		// refuses all but the one fixed text every handler attribute carries, which an
		// attribute node can only be given as a string and which holds no page code
		const handlerStub = this.handlerStub();
		const onlyHandlerStub = (text: string) =>
			text === handlerStub ? text : null;
		try {
			if (!this.defaultPolicyTaken) {
				Reflect_apply(factory.createPolicy, factory, [
					"default",
					{
						createHTML: same,
						createScriptURL: same,
						createScript: onlyHandlerStub,
					},
				]);
				this.defaultPolicyTaken = true;
			}
			this.scriptPolicy = Reflect_apply(factory.createPolicy, factory, [
				trustedTypesPolicyName(nonce),
				{ createScript: same },
			]) as { createScript(text: string): unknown };
		} catch {
			// The document's policy named another policy, so none of its script can be set
			// by the client, and the browser refuses what the page makes. That fails closed
			this.scriptPolicy = null;
		}
	}

	/**
	 * A navigation that kept this window, as the first one of a frame does from its blank
	 * document, gave it a new document. That document has its own policy and nonce, and none of
	 * this client's listeners, and its scripts run once the page's own bootstrap has returned.
	 * What the guest holds stays, as the window's own globals do in a browser.
	 */
	documentReplaced(): void {
		this.takePolicies();
		this.reinstall();
	}

	/**
	 * Script text as the browser takes it where it requires trusted text. The value is a
	 * TrustedScript, which a text sink reads as its string, and any other place that takes
	 * a string takes it as one.
	 */
	trusted(text: string): string {
		return this.scriptPolicy === null
			? text
			: (this.scriptPolicy.createScript(text) as unknown as string);
	}

	/** The handler stub, trusted, for an attribute the browser reads as script */
	trustedHandlerStub(): string {
		return this.trusted(this.handlerStub());
	}

	/** Whether a name is an event handler content attribute, whatever its case */
	isHandlerAttribute(name: string): boolean {
		return isEventHandlerAttribute(String_toLowerCase(String(name)));
	}

	/**
	 * Calls `listener` for each policy violation in this frame. The page never sees one: the
	 * report names the policy, which holds the document's nonce, and the addresses the proxy
	 * blocked.
	 */
	onViolation(listener: (report: ViolationReport) => void): () => void {
		this.violationListeners.add(listener);
		return () => {
			this.violationListeners.delete(listener);
		};
	}

	/** Runs `listener` after the realm is rebuilt following `document.open()` erased this frame's listeners */
	onReset(listener: () => void): () => void {
		this.resetListeners.add(listener);
		return () => {
			this.resetListeners.delete(listener);
		};
	}

	isScriptElement(node: unknown): node is Element {
		return (
			this.client.box.instanceof(node, "HTMLScriptElement") ||
			this.client.box.instanceof(node, "SVGScriptElement")
		);
	}

	private attribute(element: Element, name: string): string | null {
		return new this.client.native.Element(element).getAttribute(name);
	}

	private hasAttribute(element: Element, name: string): boolean {
		return new this.client.native.Element(element).hasAttribute(name);
	}

	private scriptBlockType(script: Element): string {
		const hasType = this.hasAttribute(script, "type");
		const hasLanguage = this.hasAttribute(script, "language");
		const type = hasType ? this.attribute(script, "type") : null;
		const language = hasLanguage ? this.attribute(script, "language") : null;
		return getScriptBlockTypeString(type, language, hasType, hasLanguage);
	}

	/** The text a script element runs, which is the data of its direct text children */
	scriptSource(script: Element): string {
		const children = Array_from(
			new this.client.native.Node(script).childNodes as NodeList,
		);
		let text = "";
		for (let i = 0; i < children.length; i++) {
			const child = children[i];
			if (new this.client.native.Node(child).nodeType === 3) {
				text += String(new this.client.native.CharacterData(child).data);
			}
		}
		return text;
	}

	/**
	 * Whether the element is a link that preloads a script from the proxy. The browser holds that request to
	 * the script policy, and the proxy answers it with a stub, so the preload runs nothing
	 */
	isScriptPreload(node: unknown): node is Element {
		if (!this.client.box.instanceof(node, "HTMLLinkElement")) return false;
		const element = node as Element;
		const href = this.attribute(element, "href");
		if (
			href === null ||
			!String_startsWith(href, this.client.context.prefix.href)
		) {
			return false;
		}
		const rel = this.attribute(element, "rel") ?? "";
		if (hasWhitespaceToken(rel, "modulepreload")) return true;
		return (
			hasWhitespaceToken(rel, "preload") &&
			String_toLowerCase(this.attribute(element, "as") ?? "") === "script"
		);
	}

	/** Whether the script's src (or SVG href) goes through the proxy, which answers a script with a stub */
	hasProxiedSrc(script: Element): boolean {
		const src =
			this.attribute(script, "src") ??
			this.attribute(script, "href") ??
			this.attribute(script, "xlink:href");
		return (
			src !== null && String_startsWith(src, this.client.context.prefix.href)
		);
	}

	private hasExternalSrc(script: Element): boolean {
		return (
			this.hasAttribute(script, "src") ||
			this.hasAttribute(script, "href") ||
			this.hasAttribute(script, "xlink:href")
		);
	}

	/**
	 * Makes the script one the realm can run, and says whether it is. Text that
	 * reached the element through a path the client does not hook is turned into
	 * a stub here. A script with a src the proxy does not own is left alone and
	 * stays without a nonce, so the browser refuses it.
	 */
	makeSafe(script: Element, convert = true): boolean {
		const type = this.scriptBlockType(script);
		if (!isScriptType(type)) return false;
		if (this.hasExternalSrc(script)) {
			return this.hasProxiedSrc(script);
		}
		const text = this.scriptSource(script);
		if (text === "") return false;
		if (this.isStub(text)) {
			// The browser runs a script whose text is what was last set through a trusted sink.
			// The text of this one may have arrived another way, as a clone's or a text node's
			// does, so it is set again, here, where nothing can run it
			if (convert) this.writeScriptText(script, text);
			return true;
		}
		// A script already in the document has run, and its text is left as it is
		if (!convert) return false;
		// Text nodes that were each made into a stub on the way in are the page's source again, joined
		const source = this.unstub(text);
		const stub = realmScriptFor(
			this.client.context.config,
			source,
			"(anonymous script element)",
			isModuleScriptType(type),
			false,
		);
		new this.client.native.Element(script).setAttribute(
			scriptSourceAttribute,
			bytesToBase64(TextEncoder_encode(source)),
		);
		this.writeScriptText(script, stub);
		return true;
	}

	/**
	 * Sets the text of a script through the sink the browser holds trusted text to. Only an HTML
	 * script has that sink, and the Node one does not record what it was given, so a script
	 * whose text was set through it is refused when it runs.
	 */
	writeScriptText(script: Element, text: string): void {
		const trusted = this.trusted(text);
		if (this.client.box.instanceof(script, "HTMLScriptElement")) {
			new this.client.native.HTMLScriptElement(script).text = trusted;
		} else {
			new this.client.native.Node(script).textContent = trusted;
		}
	}

	private setNonce(script: Element, value: string): void {
		if (this.client.box.instanceof(script, "SVGElement")) {
			new this.client.native.SVGElement(script).nonce = value;
		} else {
			new this.client.native.HTMLElement(script).nonce = value;
		}
	}

	/** The script elements in or under the nodes an insertion call is given */
	scriptsIn(values: readonly unknown[]): Element[] {
		return this.insertedIn(values).scripts;
	}

	/** The frame elements in or under the nodes an insertion call is given */
	framesIn(values: readonly unknown[]): Element[] {
		return this.insertedIn(values).frames;
	}

	/** The script, frame and script preload elements in or under the nodes an insertion call is given, found in one pass */
	insertedIn(values: readonly unknown[]): {
		scripts: Element[];
		frames: Element[];
		preloads: Element[];
	} {
		const scripts: Element[] = [];
		const frames: Element[] = [];
		const preloads: Element[] = [];
		const sort = (element: Element) => {
			if (this.isScriptElement(element)) Array_push(scripts, element);
			else if (this.isFrameElement(element)) Array_push(frames, element);
			else if (this.isScriptPreload(element)) Array_push(preloads, element);
		};
		for (let i = 0; i < values.length; i++) {
			const value = values[i];
			if (value === null || typeof value !== "object") continue;
			if (this.client.box.instanceof(value, "Element")) {
				sort(value as Element);
				const found = Array_from(
					new this.client.native.Element(value).querySelectorAll(
						FRAME_AND_SCRIPT_SELECTOR,
					) as NodeListOf<Element>,
				);
				for (let j = 0; j < found.length; j++) sort(found[j]);
			} else if (this.client.box.instanceof(value, "DocumentFragment")) {
				const found = Array_from(
					new this.client.native.DocumentFragment(value).querySelectorAll(
						FRAME_AND_SCRIPT_SELECTOR,
					) as NodeListOf<Element>,
				);
				for (let j = 0; j < found.length; j++) sort(found[j]);
			}
		}
		return { scripts, frames, preloads };
	}

	isFrameElement(node: unknown): node is Element {
		return (
			this.client.box.instanceof(node, "HTMLIFrameElement") ||
			this.client.box.instanceof(node, "HTMLFrameElement") ||
			this.client.box.instanceof(node, "HTMLObjectElement") ||
			this.client.box.instanceof(node, "HTMLEmbedElement")
		);
	}

	/**
	 * Gives the window of each of these frames its client now, if it has none. A same-origin
	 * frame has a window of its own the moment it is in the document, and the page can reach
	 * it by index or by name, a way that does not pass through the properties that hook it
	 * when they are read. A window the client has not reached has none of the client's hooks,
	 * so what the page does there is not held to anything.
	 */
	hookFrames(frames: readonly Element[]): void {
		for (let i = 0; i < frames.length; i++) {
			const frame = frames[i];
			if (!new this.client.native.Node(frame).isConnected) continue;
			try {
				// Reading the property is what hooks the window
				Reflect_get(frame, "contentWindow");
			} catch {
				// A frame of another origin has no window to reach
			}
		}
	}

	/** Hooks the windows of the frames under a node the page has just put markup in */
	hookFramesUnder(root: unknown): void {
		if (root === null || typeof root !== "object") return;
		let found: NodeListOf<Element>;
		if (this.client.box.instanceof(root, "Element")) {
			found = new this.client.native.Element(root).querySelectorAll(
				FRAME_SELECTOR,
			);
		} else if (this.client.box.instanceof(root, "Document")) {
			found = new this.client.native.Document(root).querySelectorAll(
				FRAME_SELECTOR,
			);
		} else if (this.client.box.instanceof(root, "DocumentFragment")) {
			found = new this.client.native.DocumentFragment(root).querySelectorAll(
				FRAME_SELECTOR,
			);
		} else {
			return;
		}
		this.hookFrames(Array_from(found));
	}

	/**
	 * Runs one operation that may run these scripts, with the nonce on each of
	 * the ones that are safe to run, and on the links that preload a script from
	 * the proxy. The nonce is gone again when it returns, and a script without a
	 * nonce is one the browser refuses.
	 */
	withNonce<T>(
		scripts: readonly Element[],
		run: () => T,
		preloads: readonly Element[] = [],
	): T {
		const nonce = this.nonce;
		if (nonce === undefined) return run();
		const stamped: Element[] = [];
		for (let i = 0; i < preloads.length; i++) {
			const link = preloads[i];
			this.setNonce(link, nonce);
			Array_push(stamped, link);
		}
		for (let i = 0; i < scripts.length; i++) {
			const script = scripts[i];
			const connected = new this.client.native.Node(script).isConnected;
			if (this.makeSafe(script, !connected)) {
				this.setNonce(script, nonce);
				Array_push(stamped, script);
			}
		}
		try {
			return run();
		} finally {
			for (let i = 0; i < stamped.length; i++) this.setNonce(stamped[i], "");
		}
	}

	/**
	 * Runs an operation that sets the text of a script in the document, which runs
	 * the script at once. The text it sets is a stub the caller made, so the nonce
	 * goes on for the one operation, to a script with no src or one the proxy owns.
	 */
	withTextNonce<T>(script: Element, run: () => T): T {
		const nonce = this.nonce;
		if (
			nonce === undefined ||
			!new this.client.native.Node(script).isConnected ||
			!isScriptType(this.scriptBlockType(script)) ||
			(this.hasExternalSrc(script) && !this.hasProxiedSrc(script))
		) {
			return run();
		}
		this.setNonce(script, nonce);
		try {
			return run();
		} finally {
			this.setNonce(script, "");
		}
	}

	/** The origin a message from this frame carries: its own, or the parent's for a blank or srcdoc frame */
	private messageOrigin(): string {
		const href = this.client.url.href;
		if (href === "about:srcdoc" || href === "about:blank") {
			const parent = this.client.box.globals.get(
				this.client.global.parent as Self,
			);
			if (parent) return parent.url.origin;
		}
		return this.client.url.origin;
	}

	/**
	 * The arguments of a `postMessage` from this frame, ready for the browser. The page
	 * on the other end has no way to know the real origin of a proxied one, so the
	 * message carries it, and the browser is told to deliver to any origin because the
	 * target's own address is the proxy's.
	 */
	wrapWindowMessage(args: readonly unknown[]): unknown[] {
		const rest: unknown[] = [];
		for (let i = 1; i < args.length; i++) rest[i - 1] = args[i];
		const options = rest[0];
		let targetOrigin: string = "*";
		if (typeof options === "string") {
			targetOrigin = options;
			rest[0] = "*";
		} else if (typeof options === "object" && options !== null) {
			const candidate = Reflect_get(options, "targetOrigin");
			if (typeof candidate === "string") targetOrigin = candidate;
			rest[0] = { ...(options as object), targetOrigin: "*" };
		}

		let target: string | null = null;
		if (targetOrigin === "*") {
			target = null;
		} else if (targetOrigin === "/") {
			target = this.client.originKey;
		} else {
			try {
				const origin = new _URL(targetOrigin).origin;
				target = origin === "null" ? `about-opaque://${Math_random()}` : origin;
			} catch {
				target = null;
			}
		}

		const wrapped: unknown[] = [
			{
				[messageFields.type]: "window",
				[messageFields.origin]: this.messageOrigin(),
				[messageFields.source]: this.client.box.registerSender(
					this.client.global as unknown as Window,
				),
				[messageFields.clientId]: this.client.id,
				[messageFields.target]: target,
				[messageFields.data]: args[0],
			},
		];
		for (let i = 0; i < rest.length; i++) Array_push(wrapped, rest[i]);
		return wrapped;
	}

	/**
	 * Posts a message made by `wrapWindowMessage` to a window. The browser takes the realm that
	 * made the call as the sender, so the call is made from here, in this frame, and the
	 * receiving page is told its source is this frame's window and not the embedder's.
	 */
	postWindowMessage(target: Window, wrapped: readonly unknown[]): undefined {
		const post = this.client.nativeStore.get("window")?.postMessage?.value;
		if (typeof post !== "function") {
			throw new Error("The frame has no native postMessage");
		}
		Reflect_apply(post, target, wrapped as unknown[]);
		return undefined;
	}

	private newEvent(detail: RealmScriptDetail): Event {
		const Ctor = this.customEventCtor ?? this.client.global.CustomEvent;
		return Reflect_construct(Ctor, [
			this.eventType,
			{ cancelable: true, detail },
		]) as Event;
	}

	/** Hands source to the embedder's realm as a classic script. Throws if nothing in the frame took it */
	runClassic(source: string): void {
		const notTaken = new this.client.native.EventTarget(
			this.client.global.document,
		).dispatchEvent(
			this.newEvent({ k: "classic", s: source, u: null, e: null }),
		);
		if (notTaken) throw new Error(REALM_NO_LISTENER_MESSAGE);
	}

	/** Runs the code of a `javascript:` URL in the realm, as a navigation to it would */
	runJavascriptUrl(url: string): void {
		this.runClassic(
			decodeJavascriptUrlBody(
				String_slice(parserReadableUrl(url), "javascript:".length),
			),
		);
	}

	/** Sets the fragment of the page's address without leaving the document */
	setHash(value: string): void {
		this.client.setHash(value);
	}

	/**
	 * Runs the code of a `javascript:` URL as a navigation to it does, in a task of its own
	 * rather than inside the call that asked for it.
	 */
	navigateToJavascriptUrl(url: string): void {
		this.later(() => this.runJavascriptUrl(url));
	}

	private later(task: () => void): void {
		const timer =
			this.nativeSetTimeout ??
			(this.client.nativeStore.get("window")?.setTimeout?.value as
				| typeof setTimeout
				| undefined);
		if (typeof timer !== "function") {
			task();
			return;
		}
		Reflect_apply(timer, this.client.global, [
			() => {
				try {
					task();
				} catch (error) {
					const report =
						this.nativeReportError ??
						(Reflect_get(this.client.global, "reportError") as
							| ((err: unknown) => void)
							| undefined);
					if (typeof report === "function") {
						Reflect_apply(report, this.client.global, [error]);
					} else {
						throw error;
					}
				}
			},
			0,
		]);
	}

	/**
	 * The source of the event handler attribute that is running. A stub holds none,
	 * so it is read back from the copy the rewriter kept: the attribute named for
	 * the event, on the element the handler belongs to.
	 */
	private handlerSource(target: unknown, event: unknown): string | null {
		let element: Element | null = null;
		if (this.client.box.instanceof(target, "Window")) {
			// A body's handlers for window events are forwarded to the window
			const document = Reflect_get(target as object, "document") as Document;
			element =
				(new this.client.native.Document(document).querySelector(
					"body, frameset",
				) as Element | null) ?? null;
		} else if (this.client.box.instanceof(target, "Element")) {
			element = target as Element;
		}
		if (element === null) return null;

		const type =
			event !== null && typeof event === "object"
				? Reflect_get(event, "type")
				: undefined;
		if (typeof type === "string") {
			const named = this.attribute(
				element,
				internalMirrorAttribute(`on${type}`),
			);
			if (named !== null) return named;
		}
		// A handler called without an event, as in `element.onclick()`, has no type to
		// name its attribute. It can only be the element's single handler
		let only: string | null = null;
		const attrNames = new this.client.native.Element(
			element,
		).getAttributeNames() as string[];
		for (let i = 0; i < attrNames.length; i++) {
			const name = attrNames[i];
			if (!String_startsWith(name, internalAttributePrefix)) continue;
			const logical = logicalMirrorAttribute(name);
			if (logical === null || !this.isHandlerAttribute(logical)) continue;
			if (only !== null) return null;
			only = this.attribute(element, name);
		}
		return only;
	}

	private readonly onStubEvent = (event: Event): void => {
		const detail = Reflect_get(event, "detail") as RealmScriptDetail | null;
		if (
			detail === null ||
			typeof detail !== "object" ||
			detail.k !== "handler" ||
			(detail.s !== null && detail.s !== undefined)
		) {
			return;
		}
		const source = this.handlerSource(detail.t, detail.ev);
		if (source !== null) detail.s = source;
	};

	private readonly onDocumentEvent = (event: Event): void => {
		const detail = Reflect_get(event, "detail") as
			| Parameters<ScramjetClient["syncDocumentInit"]>[0]
			| null;
		if (detail === null || typeof detail !== "object") return;
		const nEvent = new this.client.native.Event(event);
		nEvent.stopImmediatePropagation();
		// Cancelling signals to another runtime copy's bootstrap that this window
		// already has a live client and realm without storing any key on `window`
		nEvent.preventDefault();
		this.client.syncDocumentInit(detail);
	};

	private readonly onViolationEvent = (event: Event): void => {
		// The browser reports a violation to the page's listeners, and the report holds the
		// policy it enforced. This listener is first, and nothing after it gets the event
		new this.client.native.Event(event).stopImmediatePropagation();
		const report: ViolationReport = {
			directive: String(Reflect_get(event, "violatedDirective")),
			blockedUri: String(Reflect_get(event, "blockedURI")),
			sample: String(Reflect_get(event, "sample")),
		};
		const listeners = Array_from(this.violationListeners);
		for (let i = 0; i < listeners.length; i++) {
			try {
				listeners[i](report);
			} catch {
				// An embedder's listener that throws does not stop the others
			}
		}
	};

	/** The `a` or `area` element whose activation behavior this click would run */
	private activationLink(event: Event): Element | null {
		const path = new this.client.native.Event(
			event,
		).composedPath() as unknown[];
		for (let i = 0; i < path.length; i++) {
			const node = path[i];
			if (!this.client.box.instanceof(node, "Element")) continue;
			const element = node as Element;
			const name = String(new this.client.native.Element(element).localName);
			if (
				(name === "a" || name === "area") &&
				this.hasAttribute(element, "href")
			) {
				return element;
			}
		}
		return null;
	}

	/**
	 * Runs the code of a `javascript:` URL after the event that activated it, if
	 * nothing cancelled that event. A browser queues it as a task, and the page's
	 * handlers see the event first.
	 */
	private activate(event: Event, original: string | null): void {
		if (original === null || !isJavascriptUrl(original)) return;
		this.later(() => {
			if (!Reflect_get(event, "defaultPrevented")) {
				this.runJavascriptUrl(original);
			}
		});
	}

	private readonly onClick = (event: Event): void => {
		const mouse = event as MouseEvent;
		if (mouse.ctrlKey || mouse.metaKey || mouse.shiftKey || mouse.altKey)
			return;
		const link = this.activationLink(event);
		if (link === null) return;
		this.activate(event, this.attribute(link, internalMirrorAttribute("href")));
	};

	private readonly onSubmit = (event: Event): void => {
		const submitter = Reflect_get(event, "submitter") as Element | null;
		const form = Reflect_get(event, "target") as Element | null;
		let original: string | null = null;
		if (submitter) {
			original = this.attribute(
				submitter,
				internalMirrorAttribute("formaction"),
			);
		}
		if (original === null && form) {
			original = this.attribute(form, internalMirrorAttribute("action"));
		}
		this.activate(event, original);
	};

	private listen(): void {
		const add = (
			target: EventTarget,
			type: string,
			listener: (event: Event) => void,
		) =>
			new this.client.native.EventTarget(target).addEventListener(
				type,
				listener as EventListener,
				true,
			);
		// Every listener is one function object, so adding it again after the browser
		// erased it is a no-op for the ones still there
		add(this.client.global.document, this.eventType, this.onStubEvent);
		add(
			this.client.global as unknown as EventTarget,
			"securitypolicyviolation",
			this.onViolationEvent,
		);
		add(
			this.client.global as unknown as EventTarget,
			realmDocumentEventType(this.eventType),
			this.onDocumentEvent,
		);
		add(this.client.global as unknown as EventTarget, "click", this.onClick);
		add(this.client.global as unknown as EventTarget, "submit", this.onSubmit);
	}

	/**
	 * Takes hold of the natives this class depends on before any other client
	 * module replaces them, and starts listening. Called once, first.
	 */
	install(): void {
		if (this.installed) return;
		this.installed = true;
		this.customEventCtor = this.client.global.CustomEvent;
		const win = this.client.nativeStore.get("window");
		this.nativeSetTimeout =
			(win?.setTimeout?.value as typeof setTimeout) ?? null;
		this.nativeReportError =
			(win?.reportError?.value as ((error: unknown) => void) | undefined) ??
			null;
		this.takePolicies();
		this.listen();
	}

	/** Listens again after `document.open()` erased the document's and window's listeners */
	reinstall(): void {
		this.listen();
		const listeners = Array_from(this.resetListeners);
		for (const listener of drain(listeners)) listener();
	}
}
