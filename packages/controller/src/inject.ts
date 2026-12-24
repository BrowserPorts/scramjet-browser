import type { RawHeaders } from "@mercuryworkshop/proxy-transports";

// the remote transport the controller serves; its socket events wait for
// the connect reply, and it is ready once the controller says so
import {
	type CookieSyncSink,
	type CookieSyncUpdate,
	RemoteTransport,
} from "@mercuryworkshop/rpc";
import type { Config, Frame } from ".";
import { CONTROLLERFRAME } from "./symbols";
import type { SerializedCookieSyncEntry } from "./types";
import {
	CookieJar,
	getClient,
	realmDocumentEventType,
	ScramjetClient,
	setWasm,
	Tap,
	type ScramjetConfig,
	type ScramjetContext,
	wasmNamespace,
} from "@mercuryworkshop/scramjet";

const Navigator_serviceWorker = Object.getOwnPropertyDescriptor(
	Navigator.prototype,
	"serviceWorker",
)?.get;
const ServiceWorkerContainer_controller =
	typeof ServiceWorkerContainer !== "undefined"
		? Object.getOwnPropertyDescriptor(
				ServiceWorkerContainer.prototype,
				"controller",
			)?.get
		: undefined;

function nativeServiceWorkerController(
	win: typeof globalThis | undefined,
): ServiceWorker | null | undefined {
	if (!win) return undefined;
	try {
		const nav = win.navigator;
		const container = Navigator_serviceWorker
			? (Reflect.apply(Navigator_serviceWorker, nav, []) as
					| ServiceWorkerContainer
					| undefined)
			: nav?.serviceWorker;
		if (!container) return undefined;

		return ServiceWorkerContainer_controller
			? (Reflect.apply(
					ServiceWorkerContainer_controller,
					container,
					[],
				) as ServiceWorker | null)
			: container.controller;
	} catch {
		return undefined;
	}
}

const sw = nativeServiceWorkerController(globalThis);

const EventTarget_addEventListener = EventTarget.prototype.addEventListener;
const EventTarget_dispatchEvent = EventTarget.prototype.dispatchEvent;
const Event_preventDefault = Event.prototype.preventDefault;
const Event_stopImmediatePropagation = Event.prototype.stopImmediatePropagation;
const NativeCustomEvent =
	typeof CustomEvent === "function" ? CustomEvent : null;
const CustomEvent_detail =
	typeof CustomEvent === "function"
		? Object.getOwnPropertyDescriptor(CustomEvent.prototype, "detail")?.get
		: undefined;
const Object_create = Object.create;
const Object_getPrototypeOf = Object.getPrototypeOf;
const Window_opener =
	Object.getOwnPropertyDescriptor(window, "opener")?.get ??
	Object.getOwnPropertyDescriptor(Window.prototype, "opener")?.get;

// Fixed one-way event used ONLY as a fallback for cross-origin reused popups
// whose trapped `opener` hides the embedder Frame. Carries only a single-use
// controller-issued originToken; the owning wrapper looks up all authoritative
// document metadata from the embedder Frame and never returns ScramjetClient.
const POPUP_HANDOFF_EVENT = "__sj_doc_handoff";

function makeNullProtoEventInit(
	detail: object,
	cancelable: boolean,
): CustomEventInit {
	const init = Object_create(null) as Record<string, unknown>;
	init.bubbles = false;
	init.cancelable = cancelable;
	init.composed = false;
	init.detail = detail;
	return init as CustomEventInit;
}

function readWindowGetters(refWin: Window, TopObject: typeof Object) {
	const winProto = (refWin as unknown as { Window?: typeof Window }).Window
		?.prototype;
	return {
		frameElement:
			TopObject.getOwnPropertyDescriptor(refWin, "frameElement")?.get ??
			(winProto
				? TopObject.getOwnPropertyDescriptor(winProto, "frameElement")?.get
				: undefined),
		parent:
			TopObject.getOwnPropertyDescriptor(refWin, "parent")?.get ??
			(winProto
				? TopObject.getOwnPropertyDescriptor(winProto, "parent")?.get
				: undefined),
		opener:
			TopObject.getOwnPropertyDescriptor(refWin, "opener")?.get ??
			(winProto
				? TopObject.getOwnPropertyDescriptor(winProto, "opener")?.get
				: undefined),
	};
}

function originOfUrl(url: string | undefined): string | null {
	if (!url) return null;
	try {
		const parsed = new URL(url);
		return parsed.protocol === "http:" || parsed.protocol === "https:"
			? parsed.origin
			: null;
	} catch {
		return null;
	}
}

/**
 * The controller frame whose embedder iframe holds the document at `win`.
 *
 * Uses `realTop.Object` and `realTop.Reflect` (from the unhooked embedder
 * window via `[LegacyUnforgeable]` `window.top`) so page code in a reused
 * window can never intercept `realTop` by patching `Object`/`Reflect`.
 * Walks all the way to the outermost matching handle so a page-forged
 * `iframe[Symbol.for("controller frame handle")]` on an inner iframe is
 * ignored whenever the real embedder `Frame` wraps it.
 */
function controllerFrameAbove(
	win: Window,
	expectedPrefixPathname?: string,
): Frame | undefined {
	let TopObject: typeof Object = Object;
	let TopReflect: typeof Reflect = Reflect;
	let getters = readWindowGetters(win, TopObject);
	try {
		const realTop = win.top;
		if (realTop && realTop !== win) {
			const topObj = (realTop as unknown as { Object?: typeof Object }).Object;
			const topRef = (realTop as unknown as { Reflect?: typeof Reflect })
				.Reflect;
			if (typeof topObj === "function") TopObject = topObj;
			if (topRef && typeof topRef.apply === "function") TopReflect = topRef;
			getters = readWindowGetters(realTop, TopObject);
		}
	} catch {
		// cross-origin top; fall back to `win`'s own getters
	}
	if (typeof getters.frameElement !== "function") return undefined;

	let outermostMatch: Frame | undefined;
	let current: Window = win;
	for (let depth = 0; depth < 64; depth++) {
		let parent: Window;
		let element: unknown;
		try {
			parent =
				typeof getters.parent === "function"
					? (TopReflect.apply(getters.parent, current, []) as Window)
					: current.parent;
			element = TopReflect.apply(getters.frameElement, current, []);
		} catch {
			// A parent in another origin has nothing to read
			break;
		}
		const handle = (element as Record<symbol, Frame | undefined> | null)?.[
			CONTROLLERFRAME
		];
		if (
			handle &&
			typeof handle === "object" &&
			typeof handle.prefix === "string" &&
			handle.element === element &&
			typeof handle.getClient === "function" &&
			typeof handle.setClient === "function" &&
			(!expectedPrefixPathname ||
				expectedPrefixPathname.startsWith(handle.prefix))
		) {
			outermostMatch = handle;
		}
		if (parent === current) {
			// The top of a tree that no controller frame holds: a window another opened goes on from its opener
			let opener: Window | null;
			try {
				opener =
					typeof getters.opener === "function"
						? (TopReflect.apply(getters.opener, current, []) as Window | null)
						: (current.opener as Window | null);
			} catch {
				break;
			}
			if (!opener || opener === current) break;
			try {
				const openerTop = opener.top;
				if (openerTop && openerTop !== opener) {
					const topObj = (openerTop as unknown as { Object?: typeof Object })
						.Object;
					const topRef = (openerTop as unknown as { Reflect?: typeof Reflect })
						.Reflect;
					if (typeof topObj === "function") TopObject = topObj;
					if (topRef && typeof topRef.apply === "function") TopReflect = topRef;
					getters = readWindowGetters(openerTop, TopObject);
				}
			} catch {
				// keep current getters
			}
			current = opener;
			continue;
		}
		current = parent;
	}
	return outermostMatch;
}

/**
 * A page's copy of the controller's cookie jar, kept in step over the page's
 * own transport port, in order. A cookie the page set stays pending until the
 * controller has applied it, so a snapshot read before then cannot drop it
 * from document.cookie.
 */
class CookieMirror implements CookieSyncSink {
	private pending = new Set<SerializedCookieSyncEntry>();

	constructor(public jar: CookieJar) {}

	async track(
		entries: SerializedCookieSyncEntry[],
		applied: Promise<unknown>,
	): Promise<undefined> {
		for (const entry of entries) this.pending.add(entry);
		try {
			await applied;
		} finally {
			for (const entry of entries) this.pending.delete(entry);
		}
		return undefined;
	}

	apply(update: CookieSyncUpdate): undefined {
		if (typeof update.snapshot === "string") {
			this.jar.load(update.snapshot);
			// the page's own writes the controller has not applied yet go back
			// on top of the snapshot
			for (const { url, cookie } of this.pending) {
				this.jar.setDocumentCookie({ url: new URL(url), cookie });
			}
		} else if (update.options?.clear) {
			this.jar.clear();
		}

		for (const entry of update.cookies ?? []) {
			if (typeof entry?.url !== "string" || typeof entry.cookie !== "string") {
				continue;
			}

			try {
				this.jar.setCookies(entry.cookie, new URL(entry.url), false);
			} catch {
				console.error("Failed to set cookie", entry);
			}
		}
		return undefined;
	}
}

type Init = {
	config: Config;
	sjconfig: ScramjetConfig;
	prefix: URL;
	cookies: string;
	yieldGetInjectScripts: (
		config: Config,
		sjconfig: ScramjetConfig,
		prefix: URL,
		cookieJar: CookieJar,
		codecEncode: (input: string) => string,
		codecDecode: (input: string) => string,
	) => any;
	codecEncode: (input: string) => string;
	codecDecode: (input: string) => string;
	initHeaders: RawHeaders;
	/** document.referrer, for a document the proxy served. */
	referrer?: string;
	/** The nonce of the document's content security policy, in realm mode */
	nonce?: string;
	/** Single-use controller-issued token binding this document's authoritative origin. */
	originToken?: string;
};

export function load(init: Init) {
	const controllerFrame = controllerFrameAbove(window, init.prefix.pathname);
	const currentRealmProto = Object_getPrototypeOf({}) as object;
	const sync = {
		initHeaders: init.initHeaders,
		referrer: init.referrer,
		cookies: init.cookies,
		originToken: init.originToken,
		...(init.nonce === undefined ? {} : { nonce: init.nonce }),
	};
	const candidate =
		getClient(globalThis) ?? controllerFrame?.getClient(globalThis);
	if (candidate !== undefined && candidate.realmProto === currentRealmProto) {
		candidate.syncDocumentInit(sync);
		return;
	}
	// Fallback for cross-origin reused `window.open()` popups whose trapped
	// `opener` hides `controllerFrame`: pass ONLY the single-use `originToken`
	// through a one-way cancelable event. The owning wrapper looks up all
	// authoritative metadata from `controllerFrame` and never returns a client.
	if (init.originToken && NativeCustomEvent) {
		const detail = Object_create(null) as { token: string; nonce?: string };
		detail.token = init.originToken;
		if (init.nonce !== undefined) detail.nonce = init.nonce;
		const delivered = !EventTarget_dispatchEvent.call(
			globalThis,
			new NativeCustomEvent(
				POPUP_HANDOFF_EVENT,
				makeNullProtoEventInit(detail, true),
			),
		);
		if (delivered) return;
	}
	if (init.sjconfig.flags.realmExecution) {
		// Fallback for realm mode when a parent runtime booted with a realm event
		// type and no embedder Frame was reachable.
		const eventType = init.sjconfig.realm?.eventType;
		if (typeof eventType === "string" && eventType !== "") {
			const delivered = !EventTarget_dispatchEvent.call(
				globalThis,
				new CustomEvent(realmDocumentEventType(eventType), {
					cancelable: true,
					detail: sync,
				}),
			);
			if (delivered) return;
		}
	}
	const slot = self as unknown as Record<string, unknown>;
	if (!(wasmNamespace in slot)) {
		// the script that carries the wasm is served by the service worker, and
		// Chromium gives a frame's first, empty document no worker, nor any
		// document made inside one: a srcdoc frame in an about:blank frame asks
		// the origin server for it and gets nothing. A page with a client made
		// that document, and hooks it the way it hooks a frame it reaches into
		if (borrowClient(init, controllerFrame)) return;
		throw new Error("WASM not found in global scope!");
	}
	const wasm = Uint8Array.from(atob(String(slot[wasmNamespace])), (c) =>
		c.charCodeAt(0),
	);
	delete slot[wasmNamespace];
	setWasm(wasm);

	new ExecutionContextWrapper(globalThis, init, undefined, controllerFrame);
}

/**
 * Has the nearest ancestor (or opener) that has a client install one here, and
 * reports whether one did. An ancestor of another origin cannot be read, and
 * ends the search.
 */
function borrowClient(init: Init, controllerFrame?: Frame): boolean {
	try {
		let ancestor: Window = window;
		for (let depth = 0; depth < 64; depth++) {
			let next: Window | null = null;
			if (ancestor.parent !== ancestor) {
				next = ancestor.parent;
			} else {
				const opener = Window_opener
					? (Window_opener.call(ancestor) as Window | null)
					: (ancestor.opener as Window | null);
				if (opener && opener !== ancestor) next = opener;
			}
			if (!next) break;
			ancestor = next;
			const lender =
				getClient(ancestor) ?? controllerFrame?.getClient(ancestor);
			if (!lender) continue;
			const client = lender.init.hookSubcontext(
				globalThis as any,
				(window.frameElement as HTMLIFrameElement | null) ?? undefined,
			);
			if (!client) return false;
			client.syncDocumentInit({
				initHeaders: init.initHeaders,
				referrer: init.referrer,
				cookies: init.cookies,
				originToken: init.originToken,
				...(init.nonce === undefined ? {} : { nonce: init.nonce }),
			});
			return true;
		}
	} catch {
		// no ancestor this document may read has a client to lend
	}
	return false;
}

class ExecutionContextWrapper {
	client!: ScramjetClient;
	cookies: CookieMirror;
	cookieJar: CookieJar;
	transport: RemoteTransport;
	originUrl: string | undefined;
	controllerFrame: Frame | undefined;
	private hidden = false;
	private inheritedFrom: ExecutionContextWrapper | undefined;
	// contexts inherited from this one run in this realm, so their own page
	// events stop firing once this page goes
	private dependents = new Set<ExecutionContextWrapper>();

	private openTransport(
		inherited?: ExecutionContextWrapper,
		originToken?: string,
	): RemoteTransport {
		const channel = new MessageChannel();
		const transport = new RemoteTransport(channel.port1, {
			cookies: {
				apply: (update) => this.cookies.apply(update),
				track: (entries, applied) => this.cookies.track(entries, applied),
			},
		});
		// Prefer this window's own ServiceWorker controller so `event.source.url`
		// reflects this window, and pass any single-use controller-issued
		// `originToken` so reused cross-origin windows bind to their new origin.
		const controller =
			nativeServiceWorkerController(this.global) ??
			sw ??
			nativeServiceWorkerController(inherited?.global);
		if (!controller) {
			console.warn(
				"[scramjet] no service worker controller available for remote transport",
			);
		}
		controller?.postMessage(
			{
				$sw$initRemoteTransport: {
					port: channel.port2,
					prefix: this.init.prefix.href,
					...(originToken ? { originToken } : {}),
				},
			},
			[channel.port2],
		);
		return transport;
	}

	constructor(
		public global: typeof globalThis,
		public init: Init,
		inherited?: ExecutionContextWrapper,
		controllerFrame?: Frame,
	) {
		this.controllerFrame =
			controllerFrame ??
			inherited?.controllerFrame ??
			controllerFrameAbove(
				global as unknown as Window,
				this.init.prefix.pathname,
			);
		// an initial blank, document-written or opened window reads the same jar
		// as the window it came from
		this.cookies = inherited?.cookies ?? new CookieMirror(new CookieJar());
		this.cookieJar = this.cookies.jar;
		this.originUrl = inherited?.originUrl;
		this.inheritedFrom = inherited;
		if (!inherited) this.cookieJar.load(this.init.cookies);

		this.transport = this.openTransport(inherited, this.init.originToken);

		// a page that is hidden or gone cannot answer, so it stops holding up
		// the responses that set cookies, and catches up with a snapshot when
		// it is shown again
		inherited?.dependents.add(this);
		const onPageHide = (event: PageTransitionEvent) => {
			if (!event.isTrusted) return;
			// An inherited context (such as an initial about:blank frame) may have
			// its Window reused on navigation, so keep its transport open; a regular
			// non-inherited document being discarded (`!persisted`) disconnects
			// explicitly so Firefox/Safari (which lack MessagePort `close` events)
			// still release controller channels promptly.
			if (!event.persisted) {
				if (inherited) {
					inherited.dependents.delete(this);
				} else {
					this.transport.disconnect();
				}
			}
			this.setHidden(true);
		};
		const onPageShow = (event: PageTransitionEvent) => {
			if (event.isTrusted) this.setHidden(false);
		};
		EventTarget_addEventListener.call(
			this.global,
			"pagehide",
			onPageHide as EventListener,
		);
		EventTarget_addEventListener.call(
			this.global,
			"pageshow",
			onPageShow as EventListener,
		);
		if (this.controllerFrame && CustomEvent_detail) {
			const frame = this.controllerFrame;
			EventTarget_addEventListener.call(
				this.global,
				POPUP_HANDOFF_EVENT,
				((ev: Event) => {
					let detail: unknown;
					try {
						detail = Reflect.apply(CustomEvent_detail, ev, []);
					} catch {
						return;
					}
					if (
						!detail ||
						typeof detail !== "object" ||
						Object_getPrototypeOf(detail) !== null
					) {
						return;
					}
					const token = (detail as { token?: unknown }).token;
					if (typeof token !== "string" || !token) return;
					const authoritative = frame.consumeDocumentHandoff(token);
					if (!authoritative) return;
					Event_preventDefault.call(ev);
					Event_stopImmediatePropagation.call(ev);
					const nonce = (detail as { nonce?: unknown }).nonce;
					this.client.syncDocumentInit({
						initHeaders: authoritative.initHeaders,
						referrer: authoritative.referrer,
						cookies: authoritative.cookies,
						originToken: token,
						...(typeof nonce === "string" ? { nonce } : {}),
					});
				}) as EventListener,
				true,
			);
		}

		this.injectScramjet();
		this.originUrl = this.readLogicalUrl() ?? this.originUrl;
		this.transport.setCookieReceiver(!this.hidden, this.originUrl);
	}

	private readLogicalUrl(): string | undefined {
		try {
			const url = this.client.url;
			if (url.protocol === "http:" || url.protocol === "https:") {
				return url.href;
			}
		} catch {
			// opaque / about:blank
		}
		return undefined;
	}

	onDocumentInit(cookies?: string, originToken?: string): void {
		const nextUrl = this.readLogicalUrl();
		const prevOrigin = originOfUrl(this.originUrl);
		const nextOrigin = originOfUrl(nextUrl);
		if (prevOrigin !== nextOrigin) {
			// Reused window navigated to a different origin (e.g. initial
			// about:blank -> real page, or inherited opener origin -> cross-origin
			// popup): detach from any shared mirror and opener dependent set, open
			// a fresh SW-authenticated transport channel bound via `originToken`,
			// and load the new origin's scoped cookies.
			this.inheritedFrom?.dependents.delete(this);
			this.inheritedFrom = undefined;
			const freshJar = new CookieJar();
			if (cookies !== undefined) freshJar.load(cookies);
			this.cookies = new CookieMirror(freshJar);
			this.cookieJar = freshJar;
			this.client.context.cookieJar = freshJar;
			this.client.context.interface.getInjectScripts =
				this.init.yieldGetInjectScripts(
					this.init.config,
					this.init.sjconfig,
					this.init.prefix,
					freshJar,
					this.init.codecEncode,
					this.init.codecDecode,
				);
			this.originUrl = nextUrl;
			if (prevOrigin !== null || originToken) {
				const prevTransport = this.transport;
				this.transport = this.openTransport(undefined, originToken);
				this.client.init.transport = this.transport;
				this.client.bare.transport = this.transport;
				prevTransport.disconnect();
			}
			this.transport.setCookieReceiver(!this.hidden, this.originUrl);
		} else {
			if (cookies !== undefined) {
				this.cookies.apply({ snapshot: cookies });
			}
			if (nextUrl && !this.originUrl) {
				this.originUrl = nextUrl;
				this.transport.setCookieReceiver(!this.hidden, this.originUrl);
			}
		}
	}

	private setHidden(hidden: boolean): undefined {
		if (this.hidden === hidden) return undefined;
		this.hidden = hidden;
		this.transport.setCookieReceiver(!hidden, this.originUrl);
		for (const dependent of this.dependents) dependent.setHidden(hidden);
		return undefined;
	}

	injectScramjet() {
		const frame = this.global.frameElement as HTMLIFrameElement | null;
		// Never trust `frame[CONTROLLERFRAME]` directly: a page can define that
		// well-known Symbol on an iframe it creates. Always use the outermost
		// verified embedder Frame discovered via `controllerFrameAbove`.
		const controllerFrame =
			this.controllerFrame ??
			controllerFrameAbove(this.global.window, this.init.prefix.pathname);
		if (controllerFrame) {
			this.controllerFrame = controllerFrame;
		}
		const isTopLevel = Boolean(
			controllerFrame && frame && controllerFrame.element === frame,
		);
		const context: ScramjetContext = {
			config: this.init.sjconfig,
			prefix: this.init.prefix,
			...(this.init.nonce === undefined ? {} : { nonce: this.init.nonce }),
			cookieJar: this.cookieJar,
			interface: {
				getInjectScripts: this.init.yieldGetInjectScripts(
					this.init.config,
					this.init.sjconfig,
					this.init.prefix,
					this.cookieJar,
					this.init.codecEncode,
					this.init.codecDecode,
				),
				codecEncode: this.init.codecEncode,
				codecDecode: this.init.codecDecode,
			},
		};
		this.client = new ScramjetClient(this.global, {
			context,
			transport: this.transport,
			sendSetCookie: async (cookies, options) => {
				await this.transport.sendSetCookie(cookies, options);
			},
			shouldBlockMessageEvent: () => {
				return false;
			},
			hookSubcontext: (frameself) => {
				const context = new ExecutionContextWrapper(
					frameself,
					{
						...this.init,
						cookies: this.cookieJar.dump(),
						// a frame hooked before the proxy serves it anything keeps the
						// browser's referrer, not this document's, and has no document policy nonce yet
						referrer: undefined,
						nonce: undefined,
						originToken: undefined,
					},
					this,
					this.controllerFrame,
				);
				return context.client;
			},
			initHeaders: this.init.initHeaders,
			referrer: this.init.referrer,
			resolveClient: (key) => this.controllerFrame?.getClient(key),
			registerClient: (key, c) => this.controllerFrame?.setClient(key, c),
			onDocumentReuse: ({ cookies, originToken }) => {
				this.onDocumentInit(cookies, originToken);
			},
		});
		const frameInitContext = {
			window: this.global.window,
			client: this.client,
			isTopLevel,
			nonce: this.init.nonce,
		};
		if (controllerFrame)
			Tap.dispatch(controllerFrame.hooks.init.pre, frameInitContext, {});
		this.client.hook();
		if (controllerFrame)
			Tap.dispatch(controllerFrame.hooks.init.post, frameInitContext, {});
	}
}
