import {
	type MethodsDefinition,
	RpcHelper,
	serveRemoteTransport,
} from "@mercuryworkshop/rpc";
import {
	BareResponse,
	type ProxyTransport,
	type RawHeaders,
} from "@mercuryworkshop/proxy-transports";
import { deepmerge } from "@fastify/deepmerge";
import {
	CookieJar,
	cookieDomainMatches,
	type CookieStore,
	defaultConfig as scramjetDefaultConfig,
	isSchemefulSameSite,
	parseSetCookie,
	providers,
	rewriteInjectedJs,
	type URLMeta,
	rewriteUrl,
	ScramjetFetchHandler,
	ScramjetHeaders,
	setWasm,
	splitFragment,
	Tap,
	type CookieSyncOptions,
	type FetchHooks,
	type ScramjetClient,
	type ScramjetConfig,
	type ScramjetContext,
	type ScramjetFlags,
	type ScramjetInterface,
	Plugin,
	unrewriteUrl,
	identityName,
	wasmNamespace,
	messageFields,
} from "@mercuryworkshop/scramjet";
import { CONTROLLERFRAME } from "./symbols";
import {
	WebTransportProxyManager,
	type ControllerWebTransportConfig,
	type WebTransportBidiPair,
	type WebTransportProxySession,
	type WebTransportSessionCallbacks,
} from "./webtransport";
export {
	WebTransportProxyManager,
	type ControllerWebTransportConfig,
	type WebTransportBidiPair,
	type WebTransportProxySession,
	type WebTransportSessionCallbacks,
};
import type {
	FrameInitHooks,
	FrameLifecycleHooks,
	SerializedCookieSyncEntry,
	Controllerbound,
	ControllerToTransport,
	CookieSyncUpdate,
	SWbound,
	TransportToController,
	FrameErrorHooks,
} from "./types";
import { assertRuntimeScramjetVersion } from "./version";

declare const SCRAMJET_SCRIPT_XOR_KEY: readonly number[] | undefined;

function virtualWasmScript(bytes: Uint8Array): string {
	const key =
		typeof SCRAMJET_SCRIPT_XOR_KEY === "undefined"
			? undefined
			: SCRAMJET_SCRIPT_XOR_KEY;
	const parts: string[] = [];
	for (let start = 0; start < bytes.length; start += 0x8000) {
		const block = bytes.subarray(start, start + 0x8000);
		const encoded = key
			? block.map((byte, index) => byte ^ key[(start + index) % key.length])
			: block;
		parts.push(String.fromCharCode(...encoded));
	}
	const payload = JSON.stringify(btoa(parts.join("")));
	const target = `self[${JSON.stringify(wasmNamespace)}]`;
	if (!key) return `${target} = ${payload};`;
	return `${target} = ((data, key) => {
		const bytes = atob(data);
		let original = "";
		for (let index = 0; index < bytes.length; index++)
			original += String.fromCharCode(bytes.charCodeAt(index) ^ key[index % key.length]);
		return btoa(original);
	})(${payload},${JSON.stringify(key)});`;
}

export { versionInfo } from "./version";
export type Config = {
	prefix: string;
	scramjetPath: string;
	injectPath: string;
	wasmPath: string;
	virtualWasmPath: string;
	codec: Record<"encode" | "decode", (input: string) => string>;
};

function defaultCodecEncode(url: string): string {
	if (!url) return url;

	return encodeURIComponent(url);
}

function defaultCodecDecode(url: string): string {
	if (!url) return url;

	const decoded = decodeURIComponent(url);
	// The fork's v2 builds encoded twice. A page still running one across
	// a deploy can hand over a URL it made, so one that does not yet
	// start with a scheme is decoded again. Avoid string and regex literals
	// here because this function is serialized via Function.prototype.toString()
	// into injected bootstrap scripts where bundle-level decoders do not exist.
	const first = decoded.charCodeAt(0) | 32;
	if (first >= 97 && first <= 122) {
		for (let i = 1; i < decoded.length; i++) {
			const c = decoded.charCodeAt(i);
			if (c === 58) return decoded;
			const lc = c | 32;
			if (
				!(
					(lc >= 97 && lc <= 122) ||
					(c >= 48 && c <= 57) ||
					c === 43 ||
					c === 45 ||
					c === 46
				)
			)
				break;
		}
	}
	return decodeURIComponent(decoded);
}

export const config: Config = {
	prefix: "/~/sj/",
	scramjetPath: "/scramjet/scramjet.js",
	injectPath: "/controller/controller.inject.js",
	wasmPath: "/scramjet/scramjet.wasm",
	virtualWasmPath: "scramjet.wasm.js",
	codec: {
		encode: defaultCodecEncode,
		decode: defaultCodecDecode,
	},
};

const scramjetConfig: Partial<ScramjetConfig> = {
	flags: {
		...scramjetDefaultConfig.flags,
	},
	maskedfiles: ["inject.js", "scramjet.wasm.js"],
};

type PersistedCookieState = {
	updatedAt: number;
	cookies: string;
};

export class ManagedPlugin extends Plugin {
	frame: Frame = null!;
	dependencies: string[] = [];
	constructor(name: string, dependencies: string[]) {
		super(name);
		this.dependencies = dependencies;
	}

	install(frame: Frame): void {
		this.frame = frame;
	}
}

const COOKIE_DB_NAME = identityName("__scramjet_controller");
const COOKIE_STORE_NAME = "state";
const BROADCASTCHANNEL_NAME = identityName("__scramjet_controller_channel");
/**
 * The partition a controller keeps its cookies under when it is not given
 * one. Every controller without a partition shares it, as every controller
 * did before there were partitions.
 */
const DEFAULT_STORAGE_PARTITION = "cookies";

let cookieDbPromise: Promise<IDBDatabase> | null = null;

function parsePersistedCookieState(
	value: unknown,
): PersistedCookieState | null {
	if (
		typeof value !== "object" ||
		value === null ||
		typeof (value as PersistedCookieState).updatedAt !== "number" ||
		!Number.isFinite((value as PersistedCookieState).updatedAt) ||
		typeof (value as PersistedCookieState).cookies !== "string"
	) {
		return null;
	}

	return value as PersistedCookieState;
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () =>
			reject(request.error ?? new Error("IndexedDB request failed"));
	});
}

function transactionToPromise(transaction: IDBTransaction): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		transaction.oncomplete = () => resolve();
		transaction.onabort = () =>
			reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
		transaction.onerror = () =>
			reject(transaction.error ?? new Error("IndexedDB transaction failed"));
	});
}

function openCookieDatabase(): Promise<IDBDatabase> {
	if (cookieDbPromise) {
		return cookieDbPromise;
	}

	const promise = new Promise<IDBDatabase>((resolve, reject) => {
		const request = indexedDB.open(COOKIE_DB_NAME, 1);
		request.onupgradeneeded = () => {
			const db = request.result;
			if (!db.objectStoreNames.contains(COOKIE_STORE_NAME)) {
				db.createObjectStore(COOKIE_STORE_NAME);
			}
		};
		request.onsuccess = () => {
			const db = request.result;
			db.onclose = () => {
				if (cookieDbPromise === promise) cookieDbPromise = null;
			};
			db.onversionchange = () => {
				if (cookieDbPromise === promise) cookieDbPromise = null;
				db.close();
			};
			resolve(db);
		};
		request.onerror = () =>
			reject(request.error ?? new Error("Failed to open cookie database"));
	});

	cookieDbPromise = promise;
	promise.catch(() => {
		if (cookieDbPromise === promise) cookieDbPromise = null;
	});

	return promise;
}

async function readCookieState(
	storagePartitionKey: string,
): Promise<PersistedCookieState | null> {
	try {
		const db = await openCookieDatabase();
		const transaction = db.transaction(COOKIE_STORE_NAME, "readonly");
		const store = transaction.objectStore(COOKIE_STORE_NAME);
		const value = await requestToPromise(store.get(storagePartitionKey));
		await transactionToPromise(transaction);
		return parsePersistedCookieState(value);
	} catch (error) {
		console.error("Failed to read persisted controller cookies:", error);
		return null;
	}
}

type CookiePersistDelta = {
	clear?: boolean;
	entries?: Array<{ url: string; cookie: string; fromJs: boolean }>;
};

async function writeCookieState(
	storagePartitionKey: string,
	fallbackDump: string,
	currentUpdatedAt: number,
	delta?: CookiePersistDelta,
): Promise<{ updatedAt: number; cookies?: string }> {
	try {
		const db = await openCookieDatabase();
		const transaction = db.transaction(COOKIE_STORE_NAME, "readwrite");
		const store = transaction.objectStore(COOKIE_STORE_NAME);
		const existing = parsePersistedCookieState(
			await requestToPromise(store.get(storagePartitionKey)),
		);
		let nextCookies = fallbackDump;
		if (delta && existing && existing.updatedAt > currentUpdatedAt) {
			// Another tab persisted newer state (including possible logouts/deletions);
			// replay only this write's delta onto the persisted state inside the same
			// transaction so concurrent deletions are never resurrected.
			const replayJar = new CookieJar();
			if (!delta.clear) {
				replayJar.load(existing.cookies);
			}
			for (const item of delta.entries ?? []) {
				try {
					replayJar.setCookies(item.cookie, new URL(item.url), item.fromJs);
				} catch {
					// ignore malformed entry
				}
			}
			nextCookies = replayJar.dump();
		}
		const updatedAt = Math.max(
			Date.now(),
			currentUpdatedAt + 1,
			(existing?.updatedAt ?? 0) + 1,
		);
		const state: PersistedCookieState = {
			updatedAt,
			cookies: nextCookies,
		};
		store.put(state, storagePartitionKey);
		await transactionToPromise(transaction);
		return { updatedAt, cookies: nextCookies };
	} catch (error) {
		console.error("Failed to persist controller cookies:", error);
		return { updatedAt: currentUpdatedAt };
	}
}

function makeId(): string {
	// unguessable, since a controller's id is what the worker routes its
	// requests and its port by
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
		"",
	);
}

// how long a response that sets cookies waits for each page to apply them
const COOKIE_SYNC_ACK_TIMEOUT_MS = 1000;

/** A page's or worker's transport port, which its cookie updates travel on */
type TransportChannel = {
	id?: string;
	port: MessagePort;
	rpc: RpcHelper<TransportToController, ControllerToTransport>;
	isWorker: boolean;
	/** Logical site URL (http/https) this channel belongs to for cookie scoping. */
	originUrl?: string;
	children: Set<string>;
	/** cleared while the page is hidden or gone */
	receivesCookies: boolean;
	/** set when the page misses a deadline: it gets no updates until it answers, then a snapshot */
	behind: boolean;
};

function defaultCookiePath(url: URL): string {
	const pathname = url.pathname;
	if (!pathname || !pathname.startsWith("/")) return "/";
	const lastSlash = pathname.lastIndexOf("/");
	if (lastSlash <= 0) return "/";
	return pathname.slice(0, lastSlash);
}

function parseHttpOriginUrl(raw: string | undefined): URL | null {
	if (!raw) return null;
	try {
		const parsed = new URL(raw);
		return parsed.protocol === "http:" || parsed.protocol === "https:"
			? parsed
			: null;
	} catch {
		return null;
	}
}

function filterCookieEntriesForChannel(
	entries: SerializedCookieSyncEntry[],
	channelHost: string,
	fromJs: boolean,
): SerializedCookieSyncEntry[] {
	const out: SerializedCookieSyncEntry[] = [];
	for (const entry of entries) {
		if (typeof entry?.url !== "string" || typeof entry.cookie !== "string") {
			continue;
		}
		let entryUrl: URL;
		try {
			entryUrl = new URL(entry.url);
		} catch {
			continue;
		}
		const entryHost = entryUrl.hostname.toLowerCase();
		const parsedList = parseSetCookie(entry.cookie);
		if (parsedList.length === 0) continue;

		for (const parsed of parsedList) {
			const rawDomain = parsed.domain?.trim().toLowerCase();
			const strippedDomain = rawDomain
				? rawDomain.startsWith(".")
					? rawDomain.slice(1)
					: rawDomain
				: undefined;
			const matchesChannel = strippedDomain
				? cookieDomainMatches(channelHost, strippedDomain)
				: channelHost === entryHost;
			if (!matchesChannel) continue;

			if (parsed.httpOnly) {
				if (fromJs) continue;
				// Never leak HttpOnly cookie values into page mirrors; send a
				// synthetic deletion so any shadowed readable cookie is evicted.
				const path =
					parsed.path && parsed.path.startsWith("/")
						? parsed.path
						: defaultCookiePath(entryUrl);
				const delCookie =
					`${parsed.name}=; Path=${path}` +
					(strippedDomain ? `; Domain=${strippedDomain}` : "") +
					(parsed.partitioned ? "; Secure; Partitioned" : "") +
					"; Max-Age=0";
				out.push({ url: entry.url, cookie: delCookie });
			} else {
				out.push(entry);
			}
		}
	}
	return out;
}

const deepMerge = deepmerge();

export type ControllerInit = {
	serviceworker: ServiceWorker;
	transport: ProxyTransport;
	/** WebTransport proxy configuration (e.g. wisp-rust `wisp-wt` relay URL) */
	webTransport?: ControllerWebTransportConfig;
	/**
	 * Which storage partition this controller's cookies belong to: the key
	 * they are persisted under, and the channel controllers of the same
	 * partition keep each other in step over. Controllers of different
	 * partitions on one origin never share a cookie
	 */
	storagePartitionKey?: string;
	/**
	 * The cookie store every frame of this controller reads and writes. A store
	 * whose `ownsPersistence` is false keeps its own backing, and the
	 * controller never persists it. Unset, the providers' `createCookieStore`
	 * makes one, or a `CookieJar` the controller persists
	 */
	cookieJar?: CookieStore;
	/** The upstream proxy a request or socket goes through, if any */
	resolveProxy?: (url: URL) => Promise<string | null> | string | null;
	config?: Partial<Config>;
	scramjetConfig?: Partial<ScramjetConfig>;
};

type FrameOptions = {
	plugins?: ManagedPlugin[];
	/**
	 * Overrides of the controller's flags for this frame, and for everything
	 * loaded in it: its subframes and workers run with the same flags.
	 */
	flags?: Partial<ScramjetFlags>;
};

export class Controller {
	id: string;
	config: Config;
	scramjetConfig: ScramjetConfig;
	prefix: string;
	frames: Frame[] = [];
	serviceWorkerController: ServiceWorker;
	readonly storagePartitionKey: string;
	private resolvedCookieStore: CookieStore | undefined;
	private closed = false;
	private closing: Promise<void> | null = null;
	/** the ports pages and workers reach the transport through */
	private transportChannels = new Set<TransportChannel>();
	private workerChannelsById = new Map<string, TransportChannel>();
	private webTransportManager: WebTransportProxyManager;

	private ready: Promise<void>;
	private readyResolve!: () => void;
	public isReady: boolean = false;
	rpc: RpcHelper<Controllerbound, SWbound>;
	private port: MessagePort | null = null;

	transport: ProxyTransport;
	private cookieUpdatedAt = 0;
	private cookieSyncPromise: Promise<void> | null = null;
	private cookieWriteChain: Promise<void> = Promise.resolve();
	private cookieSyncDirty = true;
	private cookieSyncChannel: BroadcastChannel;

	private wasmAlreadyFetched = false;
	private wasmPayload: string | null = null;
	private onTabChannelMessage: (e: MessageEvent) => void = (e) => {
		this.rpc.recieve(e.data);
	};
	private onCookieSyncMessage = (event: MessageEvent) => {
		const updatedAt =
			typeof event.data === "object" && event.data !== null
				? (event.data as { updatedAt?: unknown }).updatedAt
				: undefined;
		if (typeof updatedAt !== "number" || updatedAt <= this.cookieUpdatedAt) {
			return;
		}

		this.cookieSyncDirty = true;
		// another controller of this partition persisted newer cookies; this
		// one's pages get them as a snapshot
		const before = this.cookieUpdatedAt;
		this.loadSavedCookies()
			.then(() => {
				if (this.cookieUpdatedAt === before) return;
				for (const channel of this.transportChannels)
					this.sendCookieSnapshot(channel);
			})
			.catch((error) => {
				console.error("Scramjet cookie synchronization failed:", error);
			});
	};

	private async loadScramjetWasm() {
		if (this.wasmAlreadyFetched) {
			return;
		}

		const resp = await fetch(this.config.wasmPath);
		setWasm(await resp.arrayBuffer());
		this.wasmAlreadyFetched = true;
	}

	private methods: MethodsDefinition<Controllerbound> = {
		ready: async () => {
			this.readyResolve();
		},
		request: async (data) => {
			const path = new URL(data.rawUrl).pathname;
			const frame = this.frames.find((f) => path.startsWith(f.prefix));
			if (!frame) throw new Error("No frame found for request");
			try {
				// doesn't actually *load* every request, but hold u requests until the promise finishes
				await this.loadSavedCookies();

				if (path === frame.prefix + this.config.virtualWasmPath) {
					if (!this.wasmPayload) {
						const resp = await fetch(this.config.wasmPath);
						const buf = await resp.arrayBuffer();
						this.wasmPayload = virtualWasmScript(new Uint8Array(buf));
					}

					const url = new URL(data.rawUrl) as URLMeta["base"];
					const body = rewriteInjectedJs(
						this.wasmPayload,
						"wasm",
						frame.fetchHandler.context,
						{ origin: url, base: url } as URLMeta,
					);

					return [
						{
							body,
							status: 200,
							statusText: "OK",
							headers: [
								["Content-Type", "application/javascript"],
								["Cross-Origin-Resource-Policy", "same-origin"],
							],
						},
						[],
					];
				}

				const sjheaders = ScramjetHeaders.fromRawHeaders(data.initialHeaders);

				const fetchresponse = await frame.fetchHandler.handleFetch({
					initialHeaders: sjheaders,
					rawClientUrl: data.rawClientUrl
						? new URL(data.rawClientUrl)
						: undefined,
					rawUrl: new URL(data.rawUrl),
					rawReferrer: data.rawReferrer,
					rawReferrerPolicy: data.rawReferrerPolicy,
					rawDestination: data.destination,
					method: data.method,
					mode: data.mode,
					credentials: data.credentials,
					referrer: data.referrer,
					body: data.body,
					cache: data.cache,
					clientId: data.clientId ?? "",
				});

				return [
					{
						body: fetchresponse.body,
						status: fetchresponse.status,
						statusText: fetchresponse.statusText,
						headers: fetchresponse.headers.toRawHeaders(),
					},
					fetchresponse.body instanceof ReadableStream ||
					fetchresponse.body instanceof ArrayBuffer
						? [fetchresponse.body]
						: [],
				];
			} catch (e) {
				const reqcontext: typeof frame.hooks.error.request.context = {
					rawrequest: data,
					error: e,
				};
				const reqprops: typeof frame.hooks.error.request.props = {
					setResponse: undefined,
					suppressError: false,
				};
				await Tap.dispatch(frame.hooks.error.request, reqcontext, reqprops);
				if (!reqprops.suppressError) {
					console.error("Error in controller request handler:", e);
				}
				if (reqprops.setResponse) {
					return [reqprops.setResponse, []];
				}
				throw e;
			}
		},
		initRemoteTransport: async (arg) => {
			// cookies another tab saved belong in this page's first snapshot
			await this.loadSavedCookies().catch((error) => {
				console.error("Scramjet cookie synchronization failed:", error);
			});
			const port = arg instanceof MessagePort ? arg : arg.port;
			const sourceUrl = arg instanceof MessagePort ? undefined : arg.sourceUrl;
			const originToken =
				arg instanceof MessagePort ? undefined : arg.originToken;
			let derivedOriginUrl: string | undefined =
				this.consumeDocumentOriginToken(originToken);
			if (!derivedOriginUrl && sourceUrl) {
				try {
					const parsed = new URL(sourceUrl);
					const frame = this.frames.find((f) =>
						parsed.pathname.startsWith(f.prefix),
					);
					if (frame) {
						const logical = unrewriteUrl(parsed, frame.fetchHandler.context);
						const logicalUrl = parseHttpOriginUrl(logical);
						if (logicalUrl) derivedOriginUrl = logicalUrl.href;
					}
				} catch {
					// about:blank / non-proxied sourceUrl
				}
			}
			this.attachTransportPort(port, false, undefined, derivedOriginUrl);
		},
	};

	private documentOriginTokens = new Map<
		string,
		{
			originUrl: string;
			initHeaders: RawHeaders;
			referrer?: string;
			cookies: string;
			expiresAt: number;
		}
	>();

	/**
	 * Issues a single-use token binding a newly served HTTP(S) HTML document to
	 * its authoritative origin and response metadata for reused-window handoff
	 * and fresh transport channel binding.
	 */
	issueDocumentOriginToken(entry: {
		originUrl: string;
		initHeaders: RawHeaders;
		referrer?: string;
		cookies: string;
	}): string {
		const now = Date.now();
		if (this.documentOriginTokens.size >= 512) {
			for (const [k, v] of this.documentOriginTokens) {
				if (v.expiresAt <= now) this.documentOriginTokens.delete(k);
			}
			while (this.documentOriginTokens.size >= 512) {
				const oldest = this.documentOriginTokens.keys().next().value;
				if (oldest === undefined) break;
				this.documentOriginTokens.delete(oldest);
			}
		}
		const token = makeId();
		this.documentOriginTokens.set(token, {
			...entry,
			expiresAt: now + 60_000,
		});
		return token;
	}

	/**
	 * Reads the authoritative document metadata for a handoff token without
	 * consuming its transport-binding grant (consumed on `initRemoteTransport`).
	 */
	peekDocumentOriginHandoff(token: string | undefined): {
		originUrl: string;
		initHeaders: RawHeaders;
		referrer?: string;
		cookies: string;
	} | null {
		if (typeof token !== "string" || !token) return null;
		const entry = this.documentOriginTokens.get(token);
		if (!entry) return null;
		if (entry.expiresAt <= Date.now()) {
			this.documentOriginTokens.delete(token);
			return null;
		}
		return {
			originUrl: entry.originUrl,
			initHeaders: entry.initHeaders,
			referrer: entry.referrer,
			cookies: entry.cookies,
		};
	}

	private consumeDocumentOriginToken(
		token: string | undefined,
	): string | undefined {
		if (typeof token !== "string" || !token) return undefined;
		const entry = this.documentOriginTokens.get(token);
		if (!entry) return undefined;
		this.documentOriginTokens.delete(token);
		if (entry.expiresAt <= Date.now()) return undefined;
		return parseHttpOriginUrl(entry.originUrl)?.href ?? undefined;
	}

	private detachTransportChannel(channel: TransportChannel): void {
		if (!this.transportChannels.delete(channel)) return;
		if (channel.id && this.workerChannelsById.get(channel.id) === channel) {
			this.workerChannelsById.delete(channel.id);
		}
		for (const childId of Array.from(channel.children)) {
			const child = this.workerChannelsById.get(childId);
			if (child) this.detachTransportChannel(child);
		}
		channel.children.clear();
		this.webTransportManager.closeOwnerSessions(channel);
		for (const callback of channel.rpc.promiseCallbacks.values()) {
			callback.reject(new Error("Scramjet transport channel closed"));
		}
		channel.rpc.promiseCallbacks.clear();
		try {
			channel.port.close();
		} catch {
			// a port the page or worker already closed
		}
	}

	private attachTransportPort(
		port: MessagePort,
		isWorker: boolean,
		channelId?: string,
		originUrl?: string,
	): TransportChannel | null {
		if (this.closed || this.closing) {
			try {
				port.close();
			} catch {
				// ignore
			}
			return null;
		}
		const channel = {
			id: channelId,
			port,
			isWorker,
			originUrl,
			children: new Set<string>(),
			receivesCookies: true,
			behind: false,
		} as TransportChannel;
		// Clean up channel and owned WebTransport sessions if the peer exits abruptly
		port.addEventListener("close", () => {
			this.detachTransportChannel(channel);
		});
		// the transport is read on every request and socket, so a transport
		// swapped with `setTransport` reaches the pages already connected
		channel.rpc = serveRemoteTransport(port, {
			transport: () => this.transport,
			resolveProxy: (url) => this.init.resolveProxy?.(url),
			onConnect: async ({ url, requestHeaders }) => {
				// Pages and workers never hold HttpOnly cookies in their local mirrors;
				// always compute the authoritative Cookie header on the controller after
				// awaiting any pending cookie writes.
				await this.cookieWriteChain.catch(() => {});
				await this.loadSavedCookies().catch(() => {});
				const withoutCookie = requestHeaders.filter(
					([k]) => k.toLowerCase() !== "cookie",
				);
				const originHeader =
					withoutCookie.find(([k]) => k.toLowerCase() === "origin")?.[1] ??
					"null";
				let sameSite = false;
				if (originHeader && originHeader !== "null") {
					try {
						sameSite = isSchemefulSameSite(new URL(originHeader), url);
					} catch {
						sameSite = false;
					}
				}
				const cookies = this.cookieJar.getCookies(
					url,
					false,
					sameSite ? "strict" : "cross-site",
				);
				if (!cookies) return withoutCookie;
				return [...withoutCookie, ["Cookie", cookies]];
			},
			linkWorkerTransport: async ({
				port: workerPort,
				channelId: childId,
				originUrl: workerOriginUrl,
				isSharedWorker,
			}) => {
				// Only honor a worker-supplied origin URL when it matches the parent
				// channel's authenticated origin; otherwise inherit the parent origin.
				const parentOrigin = parseHttpOriginUrl(channel.originUrl)?.origin;
				const requestedOrigin = parseHttpOriginUrl(workerOriginUrl)?.origin;
				const effectiveOriginUrl =
					parentOrigin !== undefined && requestedOrigin === parentOrigin
						? workerOriginUrl
						: channel.originUrl;
				const child = this.attachTransportPort(
					workerPort,
					true,
					isSharedWorker ? undefined : childId,
					effectiveOriginUrl,
				);
				// Never bind a SharedWorker transport channel as a tab child so
				// closing one connected tab does not tear down another tab's worker.
				if (child && childId && !isSharedWorker) {
					channel.children.add(childId);
				}
			},
			disconnectTransport: async (args) => {
				if (args?.channelId) {
					if (!channel.children.has(args.channelId)) return;
					channel.children.delete(args.channelId);
					const child = this.workerChannelsById.get(args.channelId);
					if (child) this.detachTransportChannel(child);
					return;
				}
				this.detachTransportChannel(channel);
			},
			openWebTransport: async (req) => {
				let resolvedProxy: string | null = req.proxy ?? null;
				if (!resolvedProxy && this.init.resolveProxy) {
					try {
						resolvedProxy =
							(await this.init.resolveProxy(new URL(req.url))) ?? null;
					} catch {
						try {
							req.port.close();
						} catch {
							// ignore
						}
						return [
							{ result: "failure", error: "Proxy resolution failed" },
							[],
						];
					}
				}
				if (
					this.closed ||
					this.closing ||
					!this.transportChannels.has(channel)
				) {
					try {
						req.port.close();
					} catch {
						// ignore
					}
					return [
						{ result: "failure", error: "Transport channel is closed" },
						[],
					];
				}
				const result = await this.webTransportManager.open(
					req,
					resolvedProxy,
					channel,
				);
				return [result, []];
			},
			sendSetCookie: async ({ cookies }) => {
				const run = this.cookieWriteChain.then(async () => {
					await this.loadSavedCookies(true);
					// Guest RPC may never clear the shared jar and must have a bound
					// http(s) origin (fail closed if unregistered or opaque).
					const channelOrigin = parseHttpOriginUrl(channel.originUrl)?.origin;
					if (!channelOrigin) return;
					const accepted = await this.applyCookieSyncEntries(
						cookies,
						channelOrigin,
					);
					if (accepted.length === 0) return;
					await this.persistCookies({
						entries: accepted.map((e) => ({
							url: e.url,
							cookie: e.cookie,
							fromJs: true,
						})),
					});
					await this.propagateCookieSync(accepted, {}, true);
				});
				this.cookieWriteChain = run.catch(() => {});
				await run;
			},
			setCookieReceiver: async ({ active, originUrl: nextOriginUrl }) => {
				channel.receivesCookies = active;
				channel.behind = false;
				if (nextOriginUrl !== undefined) {
					const existingOrigin = parseHttpOriginUrl(channel.originUrl)?.origin;
					const nextOrigin = parseHttpOriginUrl(nextOriginUrl)?.origin;
					// Bind origin only once per transport channel (initial about:blank ->
					// first http(s) origin, or same-origin path update); a cross-origin
					// navigation opens a fresh SW-authenticated transport channel.
					if (
						nextOrigin &&
						(!existingOrigin || existingOrigin === nextOrigin)
					) {
						channel.originUrl = nextOriginUrl;
					}
				}
				// a page shown again (or newly registered with its origin) receives
				// an origin-scoped snapshot
				if (active) this.sendCookieSnapshot(channel);
			},
		});
		this.transportChannels.add(channel);
		if (channelId) {
			this.workerChannelsById.set(channelId, channel);
		}
		// Only push an initial snapshot once the channel's logical origin is known;
		// pages start with their origin-scoped snapshot baked in HTML and call
		// setCookieReceiver(true, originUrl) immediately upon boot.
		if (channel.originUrl) {
			this.sendCookieSnapshot(channel);
		}
		return channel;
	}

	constructor(public init: ControllerInit) {
		assertRuntimeScramjetVersion();
		this.id = makeId();
		this.config = deepMerge(config, init.config || {}) as Config;
		this.scramjetConfig = deepMerge(scramjetConfig, scramjetDefaultConfig);
		this.scramjetConfig = deepMerge(
			this.scramjetConfig,
			init.scramjetConfig || {},
		) as ScramjetConfig;
		// Always mask this controller's own runtime assets from resource timing
		// and cleaned stack traces, even if an embedder overrides asset paths
		// without duplicating them into `scramjetConfig.maskedfiles`.
		const masked = new Set<string>(this.scramjetConfig.maskedfiles ?? []);
		for (const asset of [
			this.config.scramjetPath,
			this.config.injectPath,
			this.config.wasmPath,
		]) {
			if (!asset) continue;
			try {
				masked.add(new URL(asset, location.href).href);
			} catch {
				masked.add(asset);
			}
		}
		if (this.config.virtualWasmPath) {
			masked.add(this.config.virtualWasmPath);
		}
		this.scramjetConfig.maskedfiles = Array.from(masked);
		this.prefix = this.config.prefix + this.id + "/";
		this.serviceWorkerController = init.serviceworker;
		if (
			init.storagePartitionKey !== undefined &&
			(typeof init.storagePartitionKey !== "string" ||
				init.storagePartitionKey.length === 0)
		) {
			throw new Error(
				"Scramjet Controller's storage partition key has to be a non-empty string",
			);
		}
		this.storagePartitionKey =
			init.storagePartitionKey ?? DEFAULT_STORAGE_PARTITION;
		this.resolvedCookieStore = init.cookieJar;
		this.cookieSyncChannel = new BroadcastChannel(
			init.storagePartitionKey === undefined
				? BROADCASTCHANNEL_NAME
				: `${BROADCASTCHANNEL_NAME}:${encodeURIComponent(init.storagePartitionKey)}`,
		);

		this.ready = Promise.all([
			new Promise<void>((resolve) => {
				this.readyResolve = resolve;
			}),
			this.loadScramjetWasm(),
			this.loadSavedCookies(true),
		]).then(() => undefined);

		this.rpc = new RpcHelper<Controllerbound, SWbound>(
			this.methods,
			"tabchannel-" + this.id,
			(data, transfer) => {
				if (!this.port) {
					throw new Error("Port not found");
				}
				this.port.postMessage(data, transfer);
			},
		);
		this.transport = init.transport;
		this.webTransportManager = new WebTransportProxyManager(init.webTransport);

		this.cookieSyncChannel.addEventListener(
			"message",
			this.onCookieSyncMessage,
		);
		this.setupMessagePort();

		navigator.serviceWorker.addEventListener(
			"message",
			this.onServiceWorkerMessage,
		);
	}

	private onServiceWorkerMessage = (e: MessageEvent) => {
		if (this.closed || this.closing) return;
		const revive = e.data?.$controller$swrevive;
		if (revive && typeof revive === "object") {
			if (revive.id !== undefined && revive.id !== this.id) return;
			if (e.source instanceof ServiceWorker) {
				this.serviceWorkerController = e.source;
			}
			this.setupMessagePort();
		}
	};

	/**
	 * Reconnects to the service worker, for a host that knows it restarted
	 * before the worker asks for a revival itself
	 */
	async refreshServiceWorkerConnection(): Promise<void> {
		if (this.closed || this.closing) {
			throw new Error("Scramjet Controller is closed");
		}
		const registration = await navigator.serviceWorker.getRegistration(
			new URL("/", location.href).href,
		);
		const worker = registration?.active ?? navigator.serviceWorker.controller;
		if (worker) this.serviceWorkerController = worker;
		this.setupMessagePort();
	}

	/**
	 * Closes every frame - its plugins release what they hold through
	 * `hooks.lifecycle.close` first - then the ports, channels and listeners
	 * the controller opened. A closed controller makes no frames.
	 */
	close(): Promise<void> {
		this.closing ??= (async () => {
			for (const frame of this.frames) {
				try {
					await Tap.dispatch(frame.hooks.lifecycle.close, { frame }, {});
				} catch (error) {
					console.error("Scramjet frame cleanup failed:", error);
				}
				delete frame.element[CONTROLLERFRAME];
			}
			this.frames = [];
			for (const channel of this.transportChannels) {
				for (const callback of channel.rpc.promiseCallbacks.values()) {
					callback.reject(new Error("Scramjet Controller is closed"));
				}
				channel.rpc.promiseCallbacks.clear();
				try {
					channel.port.close();
				} catch {
					// a port the page already closed
				}
			}
			this.transportChannels.clear();
			this.workerChannelsById.clear();
			this.webTransportManager.closeAll();
			navigator.serviceWorker.removeEventListener(
				"message",
				this.onServiceWorkerMessage,
			);
			this.cookieSyncChannel.removeEventListener(
				"message",
				this.onCookieSyncMessage,
			);
			this.cookieSyncChannel.close();
			if (this.port) {
				this.port.removeEventListener("message", this.onTabChannelMessage);
				this.port.close();
				this.port = null;
			}
			this.closed = true;
		})();

		return this.closing;
	}

	/**
	 * The store every frame reads and writes: the one the controller was
	 * given, or else the providers' or a `CookieJar`, made once
	 */
	get cookieJar(): CookieStore {
		this.resolvedCookieStore ??=
			providers().createCookieStore?.() ?? new CookieJar();

		return this.resolvedCookieStore;
	}

	private setupMessagePort() {
		if (this.port) {
			this.port.removeEventListener("message", this.onTabChannelMessage);
			try {
				this.port.close();
			} catch {
				// ignore
			}
			this.port = null;
		}

		const channel = new MessageChannel();
		this.port = channel.port1;
		this.port.addEventListener("message", this.onTabChannelMessage);
		this.port.start();

		this.serviceWorkerController.postMessage(
			{
				$controller$init: {
					prefix: this.prefix,
					basePrefix: this.config.prefix,
					id: this.id,
				},
			},
			[channel.port2],
		);
	}

	private async applyCookieSyncEntries(
		cookies: SerializedCookieSyncEntry[] | undefined,
		allowedOrigin?: string,
	): Promise<SerializedCookieSyncEntry[]> {
		if (!Array.isArray(cookies)) {
			return [];
		}

		const accepted: SerializedCookieSyncEntry[] = [];
		for (const entry of cookies) {
			if (typeof entry?.url !== "string" || typeof entry.cookie !== "string") {
				continue;
			}

			const parsedUrl = parseHttpOriginUrl(entry.url);
			if (!parsedUrl) continue;
			if (allowedOrigin !== undefined && parsedUrl.origin !== allowedOrigin) {
				continue;
			}

			// a page's write is `document.cookie`'s, which cannot set HttpOnly
			const applied = await this.cookieJar.setCookies(
				entry.cookie,
				parsedUrl,
				true,
			);
			if (applied !== false) {
				accepted.push(entry);
			}
		}
		return accepted;
	}

	/**
	 * Hands every connected page the cookies a response or another page set,
	 * scoped to each page's origin and with HttpOnly values never sent across
	 * the boundary, each over its own port and in order, and waits until each
	 * has applied them or missed its deadline.
	 */
	async propagateCookieSync(
		cookies: SerializedCookieSyncEntry[],
		options: CookieSyncOptions = {},
		fromJs = false,
	): Promise<void> {
		const pageDeliveries: Promise<void>[] = [];
		for (const channel of this.transportChannels) {
			const channelUrl = parseHttpOriginUrl(channel.originUrl);
			if (!channelUrl) continue;
			const scopedCookies = filterCookieEntriesForChannel(
				cookies,
				channelUrl.hostname.toLowerCase(),
				fromJs,
			);
			if (scopedCookies.length === 0 && !options.clear) continue;
			const update: CookieSyncUpdate = {
				cookies: scopedCookies,
				options: options.clear ? { clear: true } : {},
			};
			if (channel.isWorker) {
				// Worker cookie updates are fire-and-forget so a busy or exited worker
				// never holds up Set-Cookie delivery on the response path
				void this.deliverCookieSync(channel, update);
			} else {
				pageDeliveries.push(this.deliverCookieSync(channel, update));
			}
		}
		await Promise.all(pageDeliveries);
	}

	private sendCookieSnapshot(channel: TransportChannel): void {
		const channelUrl = parseHttpOriginUrl(channel.originUrl);
		const snapshot =
			typeof this.cookieJar.dumpForOrigin === "function"
				? channelUrl
					? this.cookieJar.dumpForOrigin(channelUrl, true)
					: "{}"
				: this.cookieJar.dump();
		void this.deliverCookieSync(channel, { snapshot });
	}

	/**
	 * Resolves once the page has applied the update, or once it misses the
	 * deadline. Never rejects, so a busy or departed page cannot fail or stall
	 * the response that set the cookie
	 */
	private async deliverCookieSync(
		channel: TransportChannel,
		update: CookieSyncUpdate,
	): Promise<void> {
		if (!channel.receivesCookies || channel.behind) return;
		const delivered = channel.rpc.call("cookieSync", update).then(
			() => true,
			() => true,
		);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<false>((resolve) => {
			timer = setTimeout(() => resolve(false), COOKIE_SYNC_ACK_TIMEOUT_MS);
		});
		const acknowledged = await Promise.race([delivered, deadline]);
		clearTimeout(timer);
		if (acknowledged) return;

		// no more updates for a page that is not answering; it is resynced once
		// it does
		channel.behind = true;
		void delivered.then(() => {
			if (!channel.behind || !this.transportChannels.has(channel)) return;
			channel.behind = false;
			this.sendCookieSnapshot(channel);
		});
	}

	private async loadSavedCookies(force = false): Promise<void> {
		if (!force && !this.cookieSyncDirty) {
			return;
		}

		if (this.cookieSyncPromise) {
			return this.cookieSyncPromise;
		}

		// a store with its own backing is never snapshotted into ours
		if (!this.cookieJar.ownsPersistence) {
			this.cookieSyncDirty = false;
			return;
		}

		this.cookieSyncPromise = (async () => {
			const persisted = await readCookieState(this.storagePartitionKey);
			if (persisted && persisted.updatedAt > this.cookieUpdatedAt) {
				this.cookieJar.load(persisted.cookies);
				this.cookieUpdatedAt = persisted.updatedAt;
			}
			this.cookieSyncDirty = false;
		})().finally(() => {
			this.cookieSyncPromise = null;
		});

		return this.cookieSyncPromise;
	}

	async persistCookies(delta?: CookiePersistDelta): Promise<void> {
		if (!this.cookieJar.ownsPersistence) return;
		const { updatedAt, cookies } = await writeCookieState(
			this.storagePartitionKey,
			this.cookieJar.dump(),
			this.cookieUpdatedAt,
			delta,
		);
		if (updatedAt <= this.cookieUpdatedAt) {
			return;
		}

		if (cookies !== undefined && delta) {
			this.cookieJar.load(cookies);
		}
		this.cookieUpdatedAt = updatedAt;
		this.cookieSyncDirty = false;
		this.cookieSyncChannel.postMessage({
			updatedAt,
		});
	}

	setTransport(transport: ProxyTransport) {
		this.transport = transport;
		for (const frame of this.frames) {
			frame.controller.transport = transport;
			frame.fetchHandler.client.transport = transport;
		}
	}

	setWebTransport(config: ControllerWebTransportConfig) {
		this.webTransportManager.setConfig(config);
	}

	createFrame(element?: HTMLIFrameElement, options: FrameOptions = {}): Frame {
		if (this.closed || this.closing) {
			throw new Error("Scramjet Controller is closed");
		}
		if (!this.ready) {
			throw new Error(
				"Controller is not ready! Try awaiting controller.wait()",
			);
		}
		element ??= document.createElement("iframe");
		const frame = new Frame(this, element, options);
		this.frames.push(frame);
		return frame;
	}

	async wait(): Promise<void> {
		await this.ready;
	}
}

function base64Encode(text: string) {
	return btoa(
		new TextEncoder()
			.encode(text)
			.reduce(
				(data, byte) => (data.push(String.fromCharCode(byte)), data),
				[] as any,
			)
			.join(""),
	);
}

function yieldGetInjectScripts(
	config: Config,
	sjconfig: ScramjetConfig,
	prefix: URL,
	cookieJar: CookieStore,
	codecEncode: (input: string) => string,
	codecDecode: (input: string) => string,
	issueOriginToken?: (entry: {
		originUrl: string;
		initHeaders: RawHeaders;
		referrer?: string;
		cookies: string;
	}) => string,
) {
	const getInjectScripts: ScramjetInterface["getInjectScripts"] = (
		meta,
		_root,
		htmlcontext,
		script,
		transform = (source: string) => source,
	) => {
		function base64Encode(text: string) {
			return btoa(
				new TextEncoder()
					.encode(text)
					.reduce(
						(data, byte) => (data.push(String.fromCharCode(byte)), data),
						[] as any,
					)
					.join(""),
			);
		}
		const scopedCookies =
			typeof cookieJar.dumpForOrigin === "function"
				? cookieJar.dumpForOrigin(meta.origin, true)
				: cookieJar.dump();
		const originToken =
			typeof issueOriginToken === "function" &&
			(meta.origin.protocol === "http:" || meta.origin.protocol === "https:")
				? issueOriginToken({
						originUrl: meta.origin.href,
						initHeaders: htmlcontext.headers ?? [],
						referrer: htmlcontext.referrer,
						cookies: scopedCookies,
					})
				: undefined;
		return [
			script(config.scramjetPath),
			script(prefix.href + config.virtualWasmPath),
			script(config.injectPath),
			script(
				"data:text/javascript;charset=utf-8;base64," +
					base64Encode(
						transform(`
					// In realm mode the document's policy admits scripts by nonce, and the client
					// stamps the same nonce on the scripts it stubs later. This script carries it
					const nonce = (document.currentScript && document.currentScript.nonce) || undefined;
					document.querySelectorAll(${JSON.stringify("script[" + sjconfig.identity.injectedAttribute + "]")}).forEach(script => script.remove());
					// Capture load into a local and drop the bundle globals before running it.
					// controller.inject.js already captured core's exports at evaluation time,
					// so removing both globals leaves zero own properties on window in realm mode.
					const load = self[${JSON.stringify(sjconfig.identity.controllerNamespace)}].load;
					delete self[${JSON.stringify(sjconfig.identity.controllerNamespace)}];
					delete self[${JSON.stringify(sjconfig.identity.runtimeNamespace)}];
					load({
						config: ${JSON.stringify(config)},
						sjconfig: ${JSON.stringify(sjconfig)},
						prefix: new URL("${prefix.href}"),
						cookies: ${JSON.stringify(scopedCookies)},
						yieldGetInjectScripts: ${yieldGetInjectScripts.toString()},
						codecEncode: ${codecEncode.toString()},
						codecDecode: ${codecDecode.toString()},
						initHeaders: ${JSON.stringify(htmlcontext.headers ?? [])},
						referrer: ${JSON.stringify(htmlcontext.referrer)},
						nonce,${originToken !== undefined ? `\n\t\t\t\t\t\toriginToken: ${JSON.stringify(originToken)},` : ""}
					});
				`),
					),
			),
		];
	};
	return getInjectScripts;
}

const EmbedderWeakMap_get = WeakMap.prototype.get;
const EmbedderWeakMap_set = WeakMap.prototype.set;

export class Frame {
	id: string;
	prefix: string;
	/**
	 * Embedder-realm window/document -> ScramjetClient registry. Unreachable
	 * from proxied page code because `Frame` lives only on the embedder's
	 * `<iframe>` element behind the emulated top-level boundary.
	 */
	private readonly clientRegistry = new WeakMap<object, ScramjetClient>();
	private readonly consumedHandoffs = new Set<string>();

	getClient(key: object): ScramjetClient | undefined {
		if (!key || (typeof key !== "object" && typeof key !== "function")) {
			return undefined;
		}
		return EmbedderWeakMap_get.call(this.clientRegistry, key) as
			| ScramjetClient
			| undefined;
	}

	setClient(key: object, client: ScramjetClient): void {
		if (!key || (typeof key !== "object" && typeof key !== "function")) {
			return;
		}
		EmbedderWeakMap_set.call(this.clientRegistry, key, client);
	}

	/**
	 * Authoritative single-use lookup for reused cross-origin popup handoffs.
	 * Prevents page code from forging headers, referrer, or cookies on handoff.
	 */
	consumeDocumentHandoff(token: string | undefined): {
		originUrl: string;
		initHeaders: RawHeaders;
		referrer?: string;
		cookies: string;
	} | null {
		if (typeof token !== "string" || !token) return null;
		if (this.consumedHandoffs.has(token)) return null;
		const entry = this.controller.peekDocumentOriginHandoff(token);
		if (!entry) return null;
		if (this.consumedHandoffs.size >= 512) this.consumedHandoffs.clear();
		this.consumedHandoffs.add(token);
		return entry;
	}
	/**
	 * The controller's config with this frame's flags applied. A frame with its
	 * own flags takes a copy when it is created.
	 */
	scramjetConfig: ScramjetConfig;
	fetchHandler: ScramjetFetchHandler;
	hooks: {
		fetch: FetchHooks;
		init: FrameInitHooks;
		error: FrameErrorHooks;
		lifecycle: FrameLifecycleHooks;
	};

	get context(): ScramjetContext {
		return {
			config: this.scramjetConfig,
			prefix: new URL(this.prefix, location.href),
			cookieJar: this.controller.cookieJar,
			interface: {
				getInjectScripts: yieldGetInjectScripts(
					this.controller.config,
					this.scramjetConfig,
					new URL(this.prefix, location.href),
					this.controller.cookieJar,
					this.controller.config.codec.encode,
					this.controller.config.codec.decode,
					(entry) => this.controller.issueDocumentOriginToken(entry),
				),
				getWorkerInjectScripts: (
					meta,
					type,
					script,
					transform = (source: string) => source,
					workerContext,
				) => {
					let str = "";
					const workerInitHeaders = workerContext?.coep
						? [["cross-origin-embedder-policy", workerContext.coep]]
						: [];

					str += script(this.controller.config.scramjetPath);
					str += script(this.prefix + this.controller.config.virtualWasmPath);
					str += script(
						"data:text/javascript;charset=utf-8;base64," +
							base64Encode(
								transform(`
					(()=>{
						const apply = Reflect.apply;
						const hasOwn = Object.prototype.hasOwnProperty;
						const getProto = Object.getPrototypeOf;
						const isArray = Array.isArray;
						const NativeURL = URL;
						const NativeError = Error;
						const getEventData = Object.getOwnPropertyDescriptor(MessageEvent.prototype, "data").get;
						const stopImmediate = Event.prototype.stopImmediatePropagation;
						const addListener = EventTarget.prototype.addEventListener;
						const removeListener = EventTarget.prototype.removeEventListener;
						const NativePort = typeof MessagePort === "function" ? MessagePort : null;
						const NativePortProto = NativePort ? NativePort.prototype : null;
						const isPort = (v) => {
							if (!NativePortProto || !v || typeof v !== "object") return false;
							try { return getProto(v) === NativePortProto; } catch { return false; }
						};
						const { ScramjetClient, CookieJar, DeferredPortSink, RemoteTransport, setWasm } = self[${JSON.stringify(this.scramjetConfig.identity.runtimeNamespace)}];
						delete self[${JSON.stringify(this.scramjetConfig.identity.runtimeNamespace)}];

						setWasm(Uint8Array.from(atob(self[${JSON.stringify(this.scramjetConfig.identity.wasmNamespace)}]), (c) => c.charCodeAt(0)));
						delete self[${JSON.stringify(this.scramjetConfig.identity.wasmNamespace)}];

						const sjconfig = ${JSON.stringify(this.scramjetConfig)};
						const prefix = new NativeURL("${this.prefix}", location.href);
						const cookieJar = new CookieJar();
						const isDataWorker = ${JSON.stringify(meta.origin.protocol === "data:")};

						let transport = null;
						const createWorkerTransport = (reattachable) => {
							const sink = new DeferredPortSink({ reattachable });
							const rt = new RemoteTransport(sink, {
								cookies: {
									apply(update) {
										if (typeof update.snapshot === "string") {
											cookieJar.load(update.snapshot);
										} else if (update.options && update.options.clear) {
											cookieJar.clear();
										}
										if (isArray(update.cookies)) {
											for (let i = 0; i < update.cookies.length; i++) {
												const entry = update.cookies[i];
												if (entry && typeof entry.url === "string" && typeof entry.cookie === "string") {
													try {
														cookieJar.setCookies(entry.cookie, new NativeURL(entry.url), false);
													} catch {}
												}
											}
										}
									},
									track(_entries, applied) {
										return applied;
									},
								},
							});
							return { sink, rt };
						};
						const bootstrapField = ${JSON.stringify(messageFields.workerBootstrap)};
						if (!isDataWorker && "DedicatedWorkerGlobalScope" in self && typeof DeferredPortSink === "function" && typeof RemoteTransport === "function") {
							const created = createWorkerTransport(false);
							const sink = created.sink;
							transport = created.rt;
							const onBootstrap = (ev) => {
								if (!ev || !ev.isTrusted) return;
								let data;
								try { data = apply(getEventData, ev, []); } catch { return; }
								if (
									!data ||
									typeof data !== "object" ||
									!apply(hasOwn, data, [bootstrapField])
								) return;
								const payload = data[bootstrapField];
								if (!payload || typeof payload !== "object") return;
								if (apply(hasOwn, payload, ["failed"]) && payload.failed) {
									apply(stopImmediate, ev, []);
									apply(removeListener, self, ["message", onBootstrap, true]);
									sink.fail(new NativeError("Worker transport is unavailable"));
									return;
								}
								if (apply(hasOwn, payload, ["port"]) && isPort(payload.port)) {
									apply(stopImmediate, ev, []);
									apply(removeListener, self, ["message", onBootstrap, true]);
									sink.attach(payload.port);
								}
							};
							apply(addListener, self, ["message", onBootstrap, true]);
						} else if (!isDataWorker && "SharedWorkerGlobalScope" in self && typeof DeferredPortSink === "function" && typeof RemoteTransport === "function") {
							const created = createWorkerTransport(true);
							const sink = created.sink;
							transport = created.rt;
							const getEventPorts = Object.getOwnPropertyDescriptor(MessageEvent.prototype, "ports").get;
							const onConnectBootstrap = (ev) => {
								if (!ev || !ev.isTrusted) return;
								let ports;
								try { ports = apply(getEventPorts, ev, []); } catch { return; }
								const clientPort = ports && ports[0];
								if (!isPort(clientPort)) return;
								// Strip the bootstrap message on every incoming connection without
								// calling port.start() so the worker's own onmessage/start() ordering
								// stays completely unaltered.
								const onPortBootstrap = (mev) => {
									if (!mev || !mev.isTrusted) return;
									let data;
									try { data = apply(getEventData, mev, []); } catch { return; }
									if (
										!data ||
										typeof data !== "object" ||
										!apply(hasOwn, data, [bootstrapField])
									) return;
									const payload = data[bootstrapField];
									if (!payload || typeof payload !== "object") return;
									apply(stopImmediate, mev, []);
									apply(removeListener, clientPort, ["message", onPortBootstrap, true]);
									if (apply(hasOwn, payload, ["port"]) && isPort(payload.port)) {
										sink.attach(payload.port);
									}
								};
								apply(addListener, clientPort, ["message", onPortBootstrap, true]);
							};
							apply(addListener, self, ["connect", onConnectBootstrap, true]);
						}

						const context = {
							config: sjconfig,
							prefix,
							cookieJar,
							interface: {
								codecEncode: ${this.controller.config.codec.encode.toString()},
								codecDecode: ${this.controller.config.codec.decode.toString()},
							},
						};

						const client = new ScramjetClient(globalThis, {
							context,
							transport,
							initHeaders: ${JSON.stringify(workerInitHeaders)},
						});

						client.hook();
					})();
					`),
							),
					);

					return str;
				},
				codecEncode: this.controller.config.codec.encode,
				codecDecode: this.controller.config.codec.decode,
			},
		};
	}

	public plugins: ManagedPlugin[] = [];
	constructor(
		public controller: Controller,
		public element: HTMLIFrameElement,
		public options: FrameOptions = {},
	) {
		this.id = makeId();
		this.prefix = this.controller.prefix + this.id + "/";
		// without overrides the frame shares the controller's config, so changes
		// to it still reach the frame
		this.scramjetConfig = options.flags
			? {
					...controller.scramjetConfig,
					flags: { ...controller.scramjetConfig.flags, ...options.flags },
				}
			: controller.scramjetConfig;

		this.fetchHandler = new ScramjetFetchHandler({
			crossOriginIsolated: self.crossOriginIsolated,
			context: this.context,
			transport: controller.transport,
			async sendSetCookie(cookies, options) {
				const serialized = cookies.map(({ url, cookie }) => ({
					url: url.href,
					cookie,
				}));
				await controller.persistCookies({
					clear: options?.clear,
					entries: serialized.map((e) => ({
						url: e.url,
						cookie: e.cookie,
						fromJs: false,
					})),
				});
				await controller.propagateCookieSync(serialized, options, false);
			},
			async fetchBlobUrl(url, init) {
				return BareResponse.fromNativeResponse(await fetch(url, init));
			},
			async fetchDataUrl(url, init) {
				return BareResponse.fromNativeResponse(await fetch(url, init));
			},
		});

		this.hooks = {
			fetch: this.fetchHandler.hooks.fetch,
			init: Tap.create<FrameInitHooks>(),
			error: Tap.create<FrameErrorHooks>(),
			lifecycle: Tap.create<FrameLifecycleHooks>(),
		};

		element[CONTROLLERFRAME] = this;

		this.plugins = options.plugins ?? [];
		for (const plugin of this.plugins) {
			for (const dependency of plugin.dependencies) {
				const dependencyPlugin = this.plugins.find(
					(p) => p.name === dependency,
				);
				if (!dependencyPlugin) {
					throw new Error(
						`Dependency ${dependency} not found for plugin ${plugin.name}`,
					);
				}
			}
			plugin.install(this);
		}
	}

	getPlugin<T extends ManagedPlugin>(name: string): T {
		const plugin = this.plugins.find((p) => p.name === name) as T;
		if (!plugin) {
			throw new Error(`Plugin ${name} not found`);
		}
		return plugin;
	}

	back() {
		this.element.contentWindow?.history.back();
	}

	forward() {
		this.element.contentWindow?.history.forward();
	}

	reload() {
		this.element.contentWindow?.location.reload();
	}

	go(url: string) {
		const encoded = rewriteUrl(url, this.context, {
			//@ts-expect-error TODO: fix branded types leaking into core api
			origin: new URL(location.href),
			//@ts-expect-error TODO: fix branded types leaking into core api
			base: new URL(location.href),
		});
		this.element.src = this.sameDocument(url) ?? encoded;
	}

	/**
	 * The real URL of the frame's document with `url`'s fragment, when `url`
	 * is a fragment of that same document - or null.
	 *
	 * Going to `page#b` from `page#a` is a fragment navigation: it scrolls,
	 * and fires `hashchange`, without reloading anything. The browser only
	 * sees one when the frame's new URL equals its document's real URL but for
	 * the fragment, and a rewritten URL does not - it lacks the query the
	 * document was loaded with.
	 */
	private sameDocument(url: string): string | null {
		let raw: string | undefined;
		try {
			raw = this.element.contentWindow?.location.href;
		} catch {
			return null;
		}
		if (!raw) return null;

		let target: URL;
		let current: URL;
		try {
			target = new URL(url);
			current = new URL(unrewriteUrl(raw, this.context));
		} catch {
			return null;
		}

		const [withoutFragment, fragment] = splitFragment(target.href);
		// without a fragment it loads a new document, which it has to request
		// afresh
		if (fragment === null) return null;
		if (splitFragment(current.href)[0] !== withoutFragment) return null;

		return splitFragment(raw)[0] + (fragment ?? "");
	}
}
