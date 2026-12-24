/// <reference lib="WebWorker" />
/// <reference types="@types/serviceworker" />
import { RpcHelper } from "@mercuryworkshop/rpc";
import type { Controllerbound, SWbound } from "./types";
import type { RawHeaders } from "@mercuryworkshop/proxy-transports";

addEventListener("message", (e) => {
	if (!e.data) return;
	if (typeof e.data != "object") return;
	if (
		e.data.$sw$initRemoteTransport &&
		typeof e.data.$sw$initRemoteTransport == "object"
	) {
		const { port, prefix, originToken } = e.data.$sw$initRemoteTransport;
		if (!(port instanceof MessagePort) || typeof prefix !== "string") {
			return;
		}
		const safeOriginToken =
			typeof originToken === "string" && originToken.length > 0
				? originToken
				: undefined;
		const source = (e as ExtendableMessageEvent).source;
		let sourceUrl: string | undefined;
		if (source && "url" in source && typeof source.url === "string") {
			try {
				if (new URL(source.url).origin !== location.origin) {
					port.close();
					return;
				}
				sourceUrl = source.url;
			} catch {
				port.close();
				return;
			}
		}
		let prefixUrl: URL;
		try {
			prefixUrl = new URL(prefix, location.origin);
		} catch {
			port.close();
			return;
		}
		if (prefixUrl.origin !== location.origin) {
			port.close();
			return;
		}

		const pending = findTabForPath(prefixUrl.pathname).then((tab) => {
			if (!tab) {
				try {
					port.close();
				} catch {
					// ignore
				}
				console.error("No relevant controller found for transport init");
				return;
			}
			tab.rpc.call(
				"initRemoteTransport",
				{ port, sourceUrl, originToken: safeOriginToken },
				[port],
			);
		});
		(e as ExtendableMessageEvent).waitUntil(pending);
	}
});

const OWNER_LIVENESS_TTL_MS = 2000;

class ControllerReference {
	rpc: RpcHelper<SWbound, Controllerbound>;
	lastAliveAt = Date.now();

	constructor(
		public prefix: string,
		public id: string,
		public port: MessagePort,
		/** the window client that opened this port, which alone may replace it */
		public owner: string | null,
	) {
		this.rpc = new RpcHelper<SWbound, Controllerbound>(
			{
				sendSetCookie: async () => {
					// cookies reach each page over its own transport port now, so
					// nothing is broadcast to the worker's clients. This only keeps a
					// tab still running an older controller from waiting on an answer
				},
			},
			"tabchannel-" + id,
			(data, transfer) => {
				port.postMessage(data, transfer);
			},
		);
		port.onmessage = (e: MessageEvent) => {
			this.rpc.recieve(e.data);
		};
		port.onmessageerror = console.error;

		this.rpc.call("ready", undefined);
	}
}

// tab registrations only live in memory, so they vanish whenever the browser
// stops this worker. routing therefore keys off the prefix in the url, and a
// request for a tab we don't know about asks the owning page to reconnect and
// waits for it instead of falling through to the network.
//
// the prefix is whatever the page configured, so it can't be baked in here.
// every controller reports its prefix on init, and the worker keeps the set it
// has seen in cache storage, which (unlike the worker's memory) survives the
// worker being stopped.
export const config = {
	reviveTimeout: 10000,
};

const PREFIX_CACHE = "$controller$sw";
const PREFIX_KEY = new URL("/$controller$/prefixes", location.origin).href;

let knownPrefixes: string[] = [];
let prefixesLoaded = false;
const prefixesReady: Promise<void> = (async () => {
	try {
		const cache = await caches.open(PREFIX_CACHE);
		const res = await cache.match(PREFIX_KEY);
		if (res) {
			const stored = await res.json();
			if (Array.isArray(stored)) {
				for (const prefix of stored) {
					if (typeof prefix === "string") addPrefix(prefix);
				}
			}
		}
	} catch (e) {
		console.error("failed to load stored controller prefixes", e);
	} finally {
		prefixesLoaded = true;
	}
})();

function addPrefix(prefix: string): boolean {
	if (!prefix || knownPrefixes.includes(prefix)) return false;
	knownPrefixes.push(prefix);
	// longest first, so a nested prefix wins over the one containing it
	knownPrefixes.sort((a, b) => b.length - a.length);
	return true;
}

async function rememberPrefix(prefix: string) {
	await prefixesReady;
	if (!addPrefix(prefix)) return;
	try {
		const cache = await caches.open(PREFIX_CACHE);
		await cache.put(
			PREFIX_KEY,
			new Response(JSON.stringify(knownPrefixes), {
				headers: { "content-type": "application/json" },
			}),
		);
	} catch (e) {
		console.error("failed to store controller prefix", e);
	}
}

const tabs: ControllerReference[] = [];
const tabWaiters = new Map<string, Array<(tab: ControllerReference) => void>>();

addEventListener("message", (e) => {
	if (!e.data) return;
	if (typeof e.data != "object") return;
	if (!e.data.$controller$init) return;
	if (typeof e.data.$controller$init != "object") return;
	const init = e.data.$controller$init;

	// any window on the origin can post here, so an init is checked before it
	// can take a controller's place: a controller id, a prefix on this
	// origin that ends in that id, and, for an id already held, the same
	// window that opened it. A worker restarted since holds no ports, so a
	// controller reconnecting then is let in
	const source = (e as ExtendableMessageEvent).source;
	const owner = source && "id" in source ? (source as Client).id : null;
	if (
		typeof init.id !== "string" ||
		// 32 hex digits; the 8 characters of v3's earlier ids are accepted
		// for one release
		!/^(?:[0-9a-f]{32}|[0-9a-z]{8})$/.test(init.id) ||
		typeof init.prefix !== "string"
	) {
		return;
	}
	let prefixUrl: URL;
	try {
		prefixUrl = new URL(init.prefix, location.origin);
	} catch {
		return;
	}
	if (
		prefixUrl.origin !== location.origin ||
		!prefixUrl.pathname.endsWith("/" + init.id + "/")
	) {
		return;
	}
	const held = tabs.find((t) => t.id === init.id);
	if (held && held.owner !== null && held.owner !== owner) return;

	// older controllers don't send basePrefix; their tab prefix is always
	// `${basePrefix}${id}/`, so it can be recovered from that
	let basePrefix: string | undefined = init.basePrefix;
	if (typeof basePrefix !== "string" && init.prefix.endsWith(init.id + "/")) {
		basePrefix = init.prefix.slice(0, -(init.id.length + 1));
	}
	if (basePrefix) {
		(e as ExtendableMessageEvent).waitUntil(rememberPrefix(basePrefix));
	}

	const initPort = e.ports[0];
	if (!(initPort instanceof MessagePort)) {
		return;
	}

	const existing = tabs.findIndex((t) => t.id === init.id);
	if (existing !== -1) {
		evictTab(tabs[existing]);
	}
	const tab = new ControllerReference(init.prefix, init.id, initPort, owner);
	tabs.push(tab);

	const waiters = tabWaiters.get(init.id);
	if (waiters) {
		tabWaiters.delete(init.id);
		for (const resolve of waiters) resolve(tab);
	}
});

function tabIdFromPath(pathname: string): string | null {
	const prefix = knownPrefixes.find((p) => pathname.startsWith(p));
	if (!prefix) return null;
	const id = pathname.slice(prefix.length).split("/")[0];
	return id || null;
}

function evictTab(tab: ControllerReference): void {
	const idx = tabs.indexOf(tab);
	if (idx !== -1) tabs.splice(idx, 1);
	for (const cb of tab.rpc.promiseCallbacks.values()) {
		cb.reject(new Error("Controller tab is no longer alive"));
	}
	tab.rpc.promiseCallbacks.clear();
	try {
		tab.port.close();
	} catch {
		// ignore
	}
}

async function findTabForPath(
	pathname: string,
): Promise<ControllerReference | undefined> {
	const tab = tabs.find((tab) => pathname.startsWith(tab.prefix));
	if (tab) {
		if (tab.owner !== null) {
			const now = Date.now();
			if (now - tab.lastAliveAt >= OWNER_LIVENESS_TTL_MS) {
				const ownerClient = await clients.get(tab.owner).catch(() => undefined);
				if (!ownerClient) {
					evictTab(tab);
				} else {
					tab.lastAliveAt = now;
					return tab;
				}
			} else {
				return tab;
			}
		} else {
			return tab;
		}
	}

	await prefixesReady;
	const id = tabIdFromPath(pathname);
	if (!id) return undefined;

	return new Promise((resolve) => {
		let waiters = tabWaiters.get(id);
		const first = !waiters;
		if (!waiters) {
			waiters = [];
			tabWaiters.set(id, waiters);
		}

		const timeout = setTimeout(() => {
			const list = tabWaiters.get(id);
			if (list) {
				const idx = list.indexOf(onTab);
				if (idx !== -1) list.splice(idx, 1);
				if (list.length === 0) tabWaiters.delete(id);
			}
			resolve(undefined);
		}, config.reviveTimeout);
		const onTab = (tab: ControllerReference) => {
			clearTimeout(timeout);
			resolve(tab);
		};
		waiters.push(onTab);

		if (first) requestRevive(id);
	});
}

async function requestRevive(id: string) {
	const all = await self.clients.matchAll({ includeUncontrolled: true });
	for (const client of all) {
		client.postMessage({
			$controller$swrevive: { id },
		});
	}
}

export function shouldRoute(event: FetchEvent): boolean {
	// respondWith has to be called synchronously, but the stored prefixes are
	// read asynchronously. a fetch that wakes a stopped worker lands before
	// they are back, so until then claim everything and let route() pass
	// through whatever turns out not to be ours.
	if (!prefixesLoaded) return true;
	const url = new URL(event.request.url);
	if (tabIdFromPath(url.pathname)) return true;
	return tabs.some((tab) => url.pathname.startsWith(tab.prefix));
}

export async function route(event: FetchEvent): Promise<Response> {
	try {
		const url = new URL(event.request.url);
		const tab = await findTabForPath(url.pathname);
		if (!tab && !tabIdFromPath(url.pathname)) {
			// only reachable for requests claimed before the prefixes loaded
			return fetch(event.request);
		}
		if (!tab) {
			return new Response("Service Unavailable", {
				status: 503,
				headers: {
					"content-type": "text/plain",
					"cross-origin-embedder-policy": "require-corp",
					"cross-origin-resource-policy": "same-origin",
				},
			});
		}
		const client = await clients.get(event.clientId);

		const rawheaders: RawHeaders = [...event.request.headers];

		// The body as BYTES, so the transport knows how long it is.
		// Check method first so GET/HEAD never turn into buffered uploads even on
		// engines where `event.request.body` is `undefined`. For non-GET/HEAD
		// methods where `body` is null/undefined (Safari/Firefox), fall back to
		// reading `arrayBuffer()` and keep empty buffers as `null`.
		let requestBody: ArrayBuffer | null = null;
		const methodUpper = event.request.method.toUpperCase();
		if (methodUpper !== "GET" && methodUpper !== "HEAD") {
			if (event.request.body != null) {
				requestBody = await event.request.arrayBuffer();
			} else {
				const buf = await event.request.arrayBuffer();
				if (buf.byteLength > 0) requestBody = buf;
			}
		}

		const response = await tab.rpc.call(
			"request",
			{
				rawUrl: event.request.url,
				rawReferrer: event.request.referrer,
				rawReferrerPolicy: event.request.referrerPolicy,
				destination: event.request.destination,
				mode: event.request.mode,
				credentials: event.request.credentials,
				referrer: event.request.referrer,
				method: event.request.method,
				body: requestBody,
				cache: event.request.cache,
				forceCrossOriginIsolated: false,
				initialHeaders: rawheaders,
				rawClientUrl: client ? client.url : undefined,
				clientId: event.clientId || event.resultingClientId,
			},
			requestBody instanceof ReadableStream ||
				requestBody instanceof ArrayBuffer
				? [requestBody]
				: undefined,
		);

		// Fetch Response constructor rejects 101 and requires null body on 204/205/304.
		if (response.status === 101) {
			return Response.error();
		}
		const isNullBodyStatus =
			response.status === 204 ||
			response.status === 205 ||
			response.status === 304;

		return new Response(isNullBodyStatus ? null : response.body, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});
	} catch (e) {
		console.error("Service Worker error:", e);
		// A network error, not a 500. When a request cannot be made at all --
		// DNS does not resolve, the handshake dies, the transport is gone -- a
		// browser produces no response and the fetch rejects. Answering with a
		// status turns "could not reach the server" into "the server said
		// something", which is a thing no browser does and a difference the
		// page can read.
		//
		// Cloudflare's challenge reads exactly this. It probes
		// `brunhild.challenges.cloudflare.com`, which resolves nowhere for
		// anyone, and records HOW the request failed: a direct load reports
		// `fetch_error`, where answering from here reported `http_error:500`.
		// The probe exists to be failed; what it grades is the shape of the
		// failure.
		//
		// The error is still logged above, so an internal bug stays as visible
		// to whoever is debugging as it ever was -- just not to the page.
		return Response.error();
	}
}

let activateUpdates = true;

/**
 * A host worker that coordinates its own updates keeps a new version waiting,
 * so the documents open now stay paired with the runtime they loaded
 */
export function configureLifecycle(options: {
	activateUpdates?: boolean;
}): undefined {
	activateUpdates = options.activateUpdates !== false;
	return undefined;
}

addEventListener("install", () => {
	if (activateUpdates) self.skipWaiting();
});

addEventListener("activate", (event: ExtendableEvent) => {
	event.waitUntil(clients.claim());
});
