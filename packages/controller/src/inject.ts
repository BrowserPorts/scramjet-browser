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
	dispatchDocumentHandoff,
	getClientCrossBundle,
	realmDocumentEventType,
	ScramjetClient,
	setClientLookupSecret,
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
const Window_opener =
	Object.getOwnPropertyDescriptor(window, "opener")?.get ??
	Object.getOwnPropertyDescriptor(Window.prototype, "opener")?.get;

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
 * The controller frame whose iframe holds the document at `win`, found by the iframes
 * themselves. A frame that booted its own copy of the runtime cannot see the clients of
 * its ancestors, which belong to other copies, but the controller frame is a property
 * of the iframe element the application created, and that element can be read from any
 * window in the same origin. Realm mode needs it for every frame, since a frame with
 * no controller frame has no realm to send its scripts to.
 *
 * A window that another opened has no iframe above it, and takes the controller frame
 * of the window that opened it, so the page an OAuth popup loads runs its scripts in a
 * realm as the page that opened it does.
 */
function controllerFrameAbove(win: Window): Frame | undefined {
	// This window has not been hooked yet, so its own accessor is the browser's.
	// Firefox/Safari define `frameElement` on `Window.prototype` rather than as an own property.
	const read =
		Object.getOwnPropertyDescriptor(win, "frameElement")?.get ??
		Object.getOwnPropertyDescriptor(Window.prototype, "frameElement")?.get;
	if (typeof read !== "function") return undefined;
	let current: Window = win;
	for (let depth = 0; depth < 64; depth++) {
		let parent: Window;
		let element: unknown;
		try {
			parent = current.parent;
			element = Reflect.apply(read, current, []);
		} catch {
			// A parent in another origin has nothing to read
			return undefined;
		}
		const handle = (element as Record<symbol, Frame | undefined> | null)?.[
			CONTROLLERFRAME
		];
		if (handle) return handle;
		if (parent === current) {
			// The top of a tree that no controller frame holds: a window another opened goes on from its opener
			let opener: Window | null;
			try {
				opener = current.opener as Window | null;
			} catch {
				return undefined;
			}
			if (!opener || opener === current) return undefined;
			current = opener;
			continue;
		}
		current = parent;
	}
	return undefined;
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
};

export function load(init: Init) {
	const cfg = init.sjconfig as ScramjetConfig & {
		clientLookupSecret?: string;
		documentHandoffSecret?: string;
	};
	setClientLookupSecret(cfg.clientLookupSecret, cfg.documentHandoffSecret);

	const sync = {
		initHeaders: init.initHeaders,
		referrer: init.referrer,
		cookies: init.cookies,
		...(init.nonce === undefined ? {} : { nonce: init.nonce }),
	};
	if (dispatchDocumentHandoff(globalThis, sync)) {
		return;
	}
	if (init.sjconfig.flags.realmExecution) {
		// Fallback for realm mode when a parent runtime booted with a realm event
		// type but without a shared document handoff secret.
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
		if (borrowClient(init)) return;
		throw new Error("WASM not found in global scope!");
	}
	const wasm = Uint8Array.from(atob(String(slot[wasmNamespace])), (c) =>
		c.charCodeAt(0),
	);
	delete slot[wasmNamespace];
	setWasm(wasm);

	new ExecutionContextWrapper(globalThis, init);
}

/**
 * Has the nearest ancestor (or opener) that has a client install one here, and
 * reports whether one did. An ancestor of another origin cannot be read, and
 * ends the search.
 */
function borrowClient(init: Init): boolean {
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
			const lender = getClientCrossBundle(ancestor);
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
	private hidden = false;
	private inheritedFrom: ExecutionContextWrapper | undefined;
	// contexts inherited from this one run in this realm, so their own page
	// events stop firing once this page goes
	private dependents = new Set<ExecutionContextWrapper>();

	private openTransport(inherited?: ExecutionContextWrapper): RemoteTransport {
		const channel = new MessageChannel();
		const transport = new RemoteTransport(channel.port1, {
			cookies: {
				apply: (update) => this.cookies.apply(update),
				track: (entries, applied) => this.cookies.track(entries, applied),
			},
		});
		const controller =
			sw ??
			nativeServiceWorkerController(inherited?.global) ??
			nativeServiceWorkerController(this.global);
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
	) {
		// an initial blank, document-written or opened window reads the same jar
		// as the window it came from
		this.cookies = inherited?.cookies ?? new CookieMirror(new CookieJar());
		this.cookieJar = this.cookies.jar;
		this.originUrl = inherited?.originUrl;
		this.inheritedFrom = inherited;
		if (!inherited) this.cookieJar.load(this.init.cookies);

		this.transport = this.openTransport(inherited);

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

	onDocumentInit(cookies?: string): void {
		const nextUrl = this.readLogicalUrl();
		const prevOrigin = originOfUrl(this.originUrl);
		const nextOrigin = originOfUrl(nextUrl);
		if (prevOrigin !== nextOrigin) {
			// Reused window navigated to a different origin (e.g. initial
			// about:blank -> real page, or inherited opener origin -> cross-origin
			// popup): detach from any shared mirror and opener dependent set, open
			// a fresh SW-authenticated transport channel when switching away from an
			// already-bound origin, and load the new origin's scoped cookies.
			this.inheritedFrom?.dependents.delete(this);
			this.inheritedFrom = undefined;
			const freshJar = new CookieJar();
			if (cookies !== undefined) freshJar.load(cookies);
			this.cookies = new CookieMirror(freshJar);
			this.cookieJar = freshJar;
			this.client.context.cookieJar = freshJar;
			this.originUrl = nextUrl;
			if (prevOrigin !== null) {
				const prevTransport = this.transport;
				this.transport = this.openTransport();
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
		let controllerFrame = frame?.[CONTROLLERFRAME];
		let isTopLevel = true;
		if (!controllerFrame) {
			isTopLevel = false;
			let currentwin = this.global.window;
			while (currentwin.parent !== currentwin) {
				const currentclient = getClientCrossBundle(currentwin);
				if (!currentclient) {
					currentwin = currentwin.parent.window;
					continue;
				}
				const currentFrame = new currentclient.native.window(currentwin)
					.frameElement;
				if (currentFrame && currentFrame[CONTROLLERFRAME]) {
					controllerFrame = currentFrame[CONTROLLERFRAME];
					break;
				}
				currentwin = currentwin.parent.window;
			}
			if (!controllerFrame && this.init.sjconfig.flags.realmExecution) {
				controllerFrame = controllerFrameAbove(this.global.window);
			}
		}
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
					},
					this,
				);
				return context.client;
			},
			initHeaders: this.init.initHeaders,
			referrer: this.init.referrer,
			onDocumentReuse: ({ cookies }) => {
				this.onDocumentInit(cookies);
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
