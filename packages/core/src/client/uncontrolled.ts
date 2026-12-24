/**
 * Subresource relay for documents not controlled by the service worker.
 *
 * Chromium gives an initial empty `about:blank` frame (and any `srcdoc` frame
 * created inside one) no service worker controller, so a rewritten proxy URL
 * placed in `<script src>`, `<img src>`, `<link href>`, `<audio src>`, etc.
 * bypasses the service worker and hits the proxy host origin directly (404).
 *
 * When a client has no controller (`!client.isControlled`), subresource URLs
 * are fetched through the nearest controlled ancestor's native `fetch` (which
 * routes through the service worker and transport with the right destination
 * so JS/CSS still get rewritten) and handed to the DOM element as an in-memory
 * `blob:` URL owned by the uncontrolled document while the attribute mirror
 * keeps presenting the site's real URL.
 *
 * Known gaps not relayed by this layer: relative `url()`/`@import`/fonts inside
 * relayed CSS, static `import` inside relayed module scripts, `new Worker`,
 * `<link rel=preload/modulepreload>`, `<input type=image>`, `<embed>`,
 * `<object>`, and SVG `<image>`/`<use>`.
 */

import type { ScramjetClient } from "@client/index";
import { mirrorAttributeName } from "@client/attributes";
import {
	Array_splice,
	Promise_then,
	String_charCodeAt,
	String_startsWith,
	String_substring,
	String_toLowerCase,
	String_trim,
	URL_createObjectURL,
	URL_revokeObjectURL,
	_Blob,
	_Map,
	_URL,
	_Set,
	_WeakMap,
} from "@/shared/snapshot";

type SubresourceSpec = {
	destination: RequestDestination;
	fallbackMime: string;
	isModule?: boolean;
	/** Whether to wait until the element is connected before fetching. */
	needsConnection: boolean;
	/** Whether the blob URL can be revoked immediately after load/error. */
	revokeOnLoad: boolean;
};

type QueuedScript = {
	client: ScramjetClient;
	queue: ScriptQueue;
	element: Element;
	attr: string;
	gen: number;
	state: "fetching" | "ready" | "error" | "running" | "cancelled";
	blobUrl?: string;
};

type ScriptQueue = {
	items: QueuedScript[];
	running: QueuedScript | null;
};

const SUBRESOURCE_SELECTOR = "script,img,link,audio,video,source,track";
const RELAY_ATTRS = ["src", "href", "poster"];

const activeGenerations = new _WeakMap<Element, _Map<string, number>>();
const activeBlobUrls = new _WeakMap<Element, _Map<string, string>>();
const completedBlobUrls = new _WeakMap<Element, _Map<string, string>>();
const clientTrackedBlobs = new _WeakMap<ScramjetClient, _Set<string>>();
const observedDocuments = new _WeakMap<Document, MutationObserver>();
const pagehideClients = new _WeakMap<ScramjetClient, true>();
const pendingConnected = new _WeakMap<
	Element,
	_Map<string, { rawValue: string; spec: SubresourceSpec }>
>();
const documentScriptQueues = new _WeakMap<Document, ScriptQueue>();
const elementScriptEntries = new _WeakMap<Element, QueuedScript>();

function hasRelToken(rel: string | null, token: string): boolean {
	if (!rel) return false;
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

/**
 * Describes how `(element, attrName)` should be relayed in an uncontrolled
 * document, or `null` if it is not a subresource fetch attribute.
 */
export function subresourceSpecFor(
	client: ScramjetClient,
	element: Element,
	attrName: string,
): SubresourceSpec | null {
	const local = String_toLowerCase(client.attributes.localName(element));
	const attr = String_toLowerCase(attrName);

	if (local === "script" && attr === "src") {
		// In realmExecution mode, scripts are executed by the embedder realm
		// with a nonce CSP; rewriting src to a blob: URL would violate the
		// realm policy and wrap the SW's script stub.
		if (client.realm !== null) return null;
		const type = client.attributes.get(element, "type");
		const isModule = type !== null && String_toLowerCase(type) === "module";

		return {
			destination: "script",
			fallbackMime: "text/javascript",
			isModule,
			needsConnection: true,
			revokeOnLoad: true,
		};
	}

	if (local === "img" && attr === "src") {
		return {
			destination: "image",
			fallbackMime: "application/octet-stream",
			needsConnection: false,
			revokeOnLoad: true,
		};
	}

	if (local === "link" && attr === "href") {
		const rel = client.attributes.get(element, "rel");
		if (hasRelToken(rel, "stylesheet")) {
			return {
				destination: "style",
				fallbackMime: "text/css",
				needsConnection: true,
				revokeOnLoad: true,
			};
		}
		if (hasRelToken(rel, "icon")) {
			return {
				destination: "image",
				fallbackMime: "image/x-icon",
				needsConnection: true,
				revokeOnLoad: true,
			};
		}

		return null;
	}

	if (local === "video" && attr === "poster") {
		return {
			destination: "image",
			fallbackMime: "application/octet-stream",
			needsConnection: false,
			revokeOnLoad: true,
		};
	}

	if (local === "audio" && attr === "src") {
		return {
			destination: "audio",
			fallbackMime: "audio/mpeg",
			needsConnection: false,
			revokeOnLoad: false,
		};
	}

	if (local === "video" && attr === "src") {
		return {
			destination: "video",
			fallbackMime: "video/mp4",
			needsConnection: false,
			revokeOnLoad: false,
		};
	}

	if (local === "source" && attr === "src") {
		return {
			destination: "video",
			fallbackMime: "application/octet-stream",
			needsConnection: false,
			revokeOnLoad: false,
		};
	}

	if (local === "track" && attr === "src") {
		return {
			destination: "track",
			fallbackMime: "text/vtt",
			needsConnection: false,
			revokeOnLoad: false,
		};
	}

	return null;
}

function nextGeneration(element: Element, attr: string): number {
	let map = activeGenerations.get(element);
	if (!map) {
		map = new _Map<string, number>();
		activeGenerations.set(element, map);
	}
	const gen = (map.get(attr) ?? 0) + 1;
	map.set(attr, gen);

	return gen;
}

function currentGeneration(element: Element, attr: string): number {
	return activeGenerations.get(element)?.get(attr) ?? 0;
}

function trackedBlobsFor(client: ScramjetClient): _Set<string> {
	let set = clientTrackedBlobs.get(client);
	if (!set) {
		set = new _Set<string>();
		clientTrackedBlobs.set(client, set);
	}

	return set;
}

function createBlobUrl(
	client: ScramjetClient,
	buf: ArrayBuffer,
	contentType: string,
	logicalUrl: string,
): string {
	const NativeBlob = client.nativeStore.get("window")?.Blob?.value;
	const blob: Blob =
		typeof NativeBlob === "function"
			? new NativeBlob([buf], { type: contentType })
			: new _Blob([buf], { type: contentType });
	const url = client.createNativeObjectURL(blob) ?? URL_createObjectURL(blob);
	trackedBlobsFor(client).add(url);
	client.box.relayBlobs.set(url, logicalUrl);
	const lastSlash = url.lastIndexOf("/");
	if (lastSlash !== -1) {
		client.box.relayBlobIds.add(url.slice(lastSlash + 1));
	}

	return url;
}

function revokeBlobUrl(client: ScramjetClient, blobUrl: string): void {
	clientTrackedBlobs.get(client)?.delete(blobUrl);
	client.box.relayBlobs.delete(blobUrl);
	try {
		client.revokeNativeObjectURL(blobUrl);
	} catch {
		try {
			URL_revokeObjectURL(blobUrl);
		} catch {
			// already revoked or realm gone
		}
	}
}

function revokePreviousBlob(
	client: ScramjetClient,
	element: Element,
	attr: string,
) {
	const map = activeBlobUrls.get(element);
	const prev = map?.get(attr);
	if (prev) {
		map!.delete(attr);
		revokeBlobUrl(client, prev);
	}
}

function recordBlob(element: Element, attr: string, blobUrl: string) {
	let map = activeBlobUrls.get(element);
	if (!map) {
		map = new _Map<string, string>();
		activeBlobUrls.set(element, map);
	}
	map.set(attr, blobUrl);
	let done = completedBlobUrls.get(element);
	if (!done) {
		done = new _Map<string, string>();
		completedBlobUrls.set(element, done);
	}
	done.set(attr, blobUrl);
}

function dispatchNativeErrorEvent(
	client: ScramjetClient,
	element: Element,
): void {
	const NativeEvent = client.nativeStore.get("window")?.Event?.value;
	if (typeof NativeEvent !== "function") return;
	client.dispatchEvent(element, new NativeEvent("error"));
}

function setPending(
	element: Element,
	attr: string,
	rawValue: string,
	spec: SubresourceSpec,
) {
	let map = pendingConnected.get(element);
	if (!map) {
		map = new _Map();
		pendingConnected.set(element, map);
	}
	map.set(attr, { rawValue, spec });
}

function getScriptQueue(doc: Document): ScriptQueue {
	let queue = documentScriptQueues.get(doc);
	if (!queue) {
		queue = { items: [], running: null };
		documentScriptQueues.set(doc, queue);
	}

	return queue;
}

function drainScriptQueue(queue: ScriptQueue): void {
	if (queue.running !== null) return;

	while (queue.items.length > 0) {
		const head = queue.items[0];
		if (head.state === "fetching") break;

		Array_splice(queue.items, 0, 1);

		const isStale =
			head.state === "cancelled" ||
			currentGeneration(head.element, head.attr) !== head.gen ||
			!new head.client.native.Node(head.element).isConnected;

		if (isStale) {
			if (head.blobUrl) {
				revokePreviousBlob(head.client, head.element, head.attr);
			}
			if (elementScriptEntries.get(head.element) === head) {
				elementScriptEntries.delete(head.element);
			}
			continue;
		}

		if (head.state === "error") {
			if (elementScriptEntries.get(head.element) === head) {
				elementScriptEntries.delete(head.element);
			}
			dispatchNativeErrorEvent(head.client, head.element);
			continue;
		}

		if (head.state === "ready" && head.blobUrl) {
			head.state = "running";
			queue.running = head;

			// Preserve ordered execution for non-async scripts before assigning src.
			if (!head.client.attributes.raw.has(head.element, "async")) {
				try {
					new head.client.native.HTMLScriptElement(head.element).async = false;
				} catch {
					// non-HTML script element (e.g. SVGScriptElement)
				}
			}

			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				if (activeBlobUrls.get(head.element)?.get(head.attr) === head.blobUrl) {
					revokePreviousBlob(head.client, head.element, head.attr);
				}
				if (elementScriptEntries.get(head.element) === head) {
					elementScriptEntries.delete(head.element);
				}
				if (queue.running === head) {
					queue.running = null;
					drainScriptQueue(queue);
				}
			};
			const nTarget = new head.client.native.EventTarget(head.element);
			nTarget.addEventListener("load", finish, { once: true });
			nTarget.addEventListener("error", finish, { once: true });

			head.client.attributes.raw.set(head.element, head.attr, head.blobUrl);
			break;
		}
	}
}

/**
 * Cancels any in-flight or pending subresource relay for `(element, attrName)`,
 * bumps its generation counter so older fetches cannot overwrite newer values,
 * and revokes any active blob URL.
 */
export function cancelSubresourceRelay(
	client: ScramjetClient,
	element: Element,
	attrName: string,
): void {
	if (client.isControlled) return;
	const attr = String_toLowerCase(attrName);

	const hasGen = activeGenerations.get(element)?.has(attr) ?? false;
	const hasBlob = activeBlobUrls.get(element)?.has(attr) ?? false;
	const hasPending = pendingConnected.get(element)?.has(attr) ?? false;
	const queued = elementScriptEntries.get(element);
	const matchesQueue = queued !== undefined && queued.attr === attr;

	if (!hasGen && !hasBlob && !hasPending && !matchesQueue) return;

	nextGeneration(element, attr);
	revokePreviousBlob(client, element, attr);
	pendingConnected.get(element)?.delete(attr);

	if (matchesQueue) {
		queued.state = "cancelled";
		elementScriptEntries.delete(element);
		if (queued.queue.running === queued) {
			queued.queue.running = null;
		}
		drainScriptQueue(queued.queue);
	}
}

function fetchOptionsForElement(
	client: ScramjetClient,
	element: Element,
	spec: SubresourceSpec,
): { mode: string; credentials?: string } {
	const cors = client.attributes.get(element, "crossorigin");
	if (cors !== null) {
		const lower = String_toLowerCase(cors);

		return {
			mode: "cors",
			credentials: lower === "use-credentials" ? "include" : undefined,
		};
	}

	return {
		mode: spec.isModule ? "cors" : "no-cors",
	};
}

function reloadParentMediaIfSource(
	client: ScramjetClient,
	element: Element,
	attr: string,
): void {
	if (attr !== "src") return;
	if (String_toLowerCase(client.attributes.localName(element)) !== "source") {
		return;
	}
	const parent = new client.native.Node(element).parentElement;
	if (!parent) return;
	const parentLocal = String_toLowerCase(client.attributes.localName(parent));
	if (parentLocal !== "audio" && parentLocal !== "video") return;
	try {
		new client.native.HTMLMediaElement(parent).load();
	} catch {
		// ignore if media element is not loadable
	}
}

function startSubresourceFetch(
	client: ScramjetClient,
	controlled: ScramjetClient,
	element: Element,
	attr: string,
	rawValue: string,
	spec: SubresourceSpec,
) {
	cancelSubresourceRelay(client, element, attr);

	// Empty URLs must not fetch the document itself.
	if (String_trim(rawValue) === "") return;

	const controlledNative = new controlled.native.window(controlled.global);

	const { mode, credentials } = fetchOptionsForElement(client, element, spec);
	const proxyUrl = client.rewriteUrl(rawValue, {
		destination: spec.destination,
		isModule: spec.isModule,
		mode,
		credentials,
	});
	if (!String_startsWith(proxyUrl, client.context.prefix.href)) {
		nextGeneration(element, attr);
		client.attributes.raw.set(element, attr, proxyUrl);

		return;
	}

	const gen = nextGeneration(element, attr);

	// Ordered execution queue for non-async <script src> elements.
	const isOrderedScript =
		spec.destination === "script" &&
		!client.attributes.raw.has(element, "async");

	let queuedEntry: QueuedScript | null = null;
	if (isOrderedScript) {
		const doc: Document | null = new client.native.Node(element).ownerDocument;
		if (doc) {
			const queue = getScriptQueue(doc);
			queuedEntry = {
				client,
				queue,
				element,
				attr,
				gen,
				state: "fetching",
			};
			queue.items[queue.items.length] = queuedEntry;
			elementScriptEntries.set(element, queuedEntry);
		}
	}

	client.box.relayedPerformanceUrls.add(proxyUrl);
	Promise_then(
		controlledNative.fetch(proxyUrl, { mode }),
		async (resp: Response) => {
			if (currentGeneration(element, attr) !== gen) return;
			const nResp = new controlled.native.Response(resp);
			if (!nResp.ok) {
				if (queuedEntry) {
					queuedEntry.state = "error";
					drainScriptQueue(queuedEntry.queue);
				} else {
					dispatchNativeErrorEvent(client, element);
				}

				return;
			}
			const buf = await nResp.arrayBuffer();
			if (currentGeneration(element, attr) !== gen) return;

			const nHeaders = new controlled.native.Headers(nResp.headers);
			const contentType = nHeaders.get("content-type") || spec.fallbackMime;
			let logicalUrl = rawValue;
			try {
				logicalUrl = new _URL(rawValue, client.meta.base).href;
			} catch {
				// keep rawValue if unparseable
			}
			const blobUrl = createBlobUrl(client, buf, contentType, logicalUrl);
			recordBlob(element, attr, blobUrl);

			if (queuedEntry) {
				queuedEntry.blobUrl = blobUrl;
				queuedEntry.state = "ready";
				drainScriptQueue(queuedEntry.queue);

				return;
			}

			if (spec.revokeOnLoad) {
				const cleanup = () => {
					if (activeBlobUrls.get(element)?.get(attr) === blobUrl) {
						revokePreviousBlob(client, element, attr);
					}
				};
				const nTarget = new client.native.EventTarget(element);
				nTarget.addEventListener("load", cleanup, { once: true });
				nTarget.addEventListener("error", cleanup, { once: true });
			}

			// Mirror stays set to `rawValue`, so page reads still see the site URL.
			client.attributes.raw.set(element, attr, blobUrl);
			reloadParentMediaIfSource(client, element, attr);
		},
		() => {
			if (currentGeneration(element, attr) !== gen) return;
			if (queuedEntry) {
				queuedEntry.state = "error";
				drainScriptQueue(queuedEntry.queue);
			} else {
				dispatchNativeErrorEvent(client, element);
			}
		},
	);
}

/**
 * Attempts to intercept and relay an attribute write on a subresource element
 * in an uncontrolled document. Returns `true` if handled (so the caller must
 * NOT write the doomed `/~/sj/...` URL into the live attribute).
 */
export function maybeRelaySubresourceAttribute(
	client: ScramjetClient,
	element: Element,
	qualifiedName: string,
	rawValue: string,
): boolean {
	if (client.isControlled) return false;

	// Always invalidate any in-flight relay for this attribute, even if the new
	// value is non-proxied (`data:`, `blob:`, `""`) or `link.rel` changed.
	cancelSubresourceRelay(client, element, qualifiedName);

	const spec = subresourceSpecFor(client, element, qualifiedName);
	if (!spec) return false;

	const controlled = client.controlledClient();
	if (!controlled) return false;

	// Empty URLs must not relay a fetch of the document itself.
	if (String_trim(rawValue) === "") {
		client.attributes.raw.set(
			element,
			mirrorAttributeName(qualifiedName),
			rawValue,
		);
		client.attributes.raw.set(element, qualifiedName, "");

		return true;
	}

	const probeUrl = client.rewriteUrl(rawValue);
	if (!String_startsWith(probeUrl, client.context.prefix.href)) {
		return false;
	}

	const attr = String_toLowerCase(qualifiedName);
	// Record the mirror first so the page immediately reads back its own value,
	// and clear any live attribute so the browser never asks the host origin.
	client.attributes.raw.set(
		element,
		mirrorAttributeName(qualifiedName),
		rawValue,
	);
	client.attributes.raw.remove(element, qualifiedName);

	const isConnected = new client.native.Node(element).isConnected;
	if (spec.needsConnection && !isConnected) {
		// Ensure an observer is attached even if the document lost SW control after client.hook()
		observeUncontrolledDocument(client, client.global as Self);
		setPending(element, attr, rawValue, spec);

		return true;
	}

	pendingConnected.get(element)?.delete(attr);
	startSubresourceFetch(client, controlled, element, attr, rawValue, spec);

	return true;
}

/**
 * Triggers any deferred subresource relays on `node` and its descendants once
 * inserted into a connected uncontrolled document, as well as any parsed
 * mirrored elements whose live attribute was stripped by `htmlRules` (or whose
 * live attribute is a stale cloned `blob:` URL).
 */
export function activateSubresourcesInSubtree(
	client: ScramjetClient,
	root: Node,
): void {
	if (client.isControlled) return;
	const controlled = client.controlledClient();
	if (!controlled) return;

	const nNode = new client.native.Node(root);
	const what = nNode.nodeType;
	if (what !== 1 && what !== 9 && what !== 11) return;

	const checkElement = (el: Element) => {
		if (!new client.native.Node(el).isConnected) return;

		const pending = pendingConnected.get(el);
		if (pending && pending.size > 0) {
			const entries: [string, { rawValue: string; spec: SubresourceSpec }][] =
				[];
			pending.forEach((v, k) => {
				entries[entries.length] = [k, v];
			});
			pending.clear();
			for (let i = 0; i < entries.length; i++) {
				const pair = entries[i];
				const attr = pair[0];
				const entry = pair[1];
				// Recompute spec in case `type` or `rel` was set after `src`/`href`
				const freshSpec = subresourceSpecFor(client, el, attr) ?? entry.spec;
				startSubresourceFetch(
					client,
					controlled,
					el,
					attr,
					entry.rawValue,
					freshSpec,
				);
			}

			return;
		}

		// Handle parsed elements whose live `src`/`href` was stripped by
		// `htmlRules`, or clones carrying a stale `blob:` URL not owned by `el`.
		for (let i = 0; i < RELAY_ATTRS.length; i++) {
			const attr = RELAY_ATTRS[i];
			const spec = subresourceSpecFor(client, el, attr);
			if (!spec) continue;
			const live = client.attributes.raw.get(el, attr);
			const ownedBlob = activeBlobUrls.get(el)?.get(attr);
			// Only scripts execute once and stay inert after load; stylesheets and
			// media elements still need re-fetching if reattached after revocation.
			const completedBlob =
				spec.destination === "script"
					? completedBlobUrls.get(el)?.get(attr)
					: undefined;
			const isStaleClonedBlob =
				live !== null &&
				String_startsWith(live, "blob:") &&
				live !== ownedBlob &&
				live !== completedBlob;

			if (live !== null && !isStaleClonedBlob) continue;
			const mirrored = client.attributes.raw.get(el, mirrorAttributeName(attr));
			if (mirrored === null || String_trim(mirrored) === "") continue;
			if (!isStaleClonedBlob && currentGeneration(el, attr) > 0) continue;
			if (isStaleClonedBlob) {
				client.attributes.raw.remove(el, attr);
			}
			startSubresourceFetch(client, controlled, el, attr, mirrored, spec);
		}
	};

	if (what === 1) checkElement(root as Element);

	const container =
		what === 1
			? new client.native.Element(root)
			: what === 9
				? new client.native.Document(root)
				: new client.native.DocumentFragment(root);
	const found: NodeListOf<Element> =
		container.querySelectorAll(SUBRESOURCE_SELECTOR);
	for (let i = 0; i < found.length; i++) {
		checkElement(found[i]);
	}
}

/**
 * Re-relays cloned subresource elements in an uncontrolled document whose
 * copied live attribute is a `blob:` URL (which may already be revoked) or was
 * stripped while mirrored.
 */
export function clonedSubresources(
	client: ScramjetClient,
	_original: Node,
	clone: Node,
): void {
	if (client.isControlled) return;
	const controlled = client.controlledClient();
	if (!controlled) return;

	const nNode = new client.native.Node(clone);
	const what = nNode.nodeType;
	if (what !== 1 && what !== 9 && what !== 11) return;

	const handleElement = (el: Element) => {
		for (let i = 0; i < RELAY_ATTRS.length; i++) {
			const attr = RELAY_ATTRS[i];
			const mirrored = client.attributes.raw.get(el, mirrorAttributeName(attr));
			if (mirrored === null || String_trim(mirrored) === "") continue;

			const live = client.attributes.raw.get(el, attr);
			if (live !== null && !String_startsWith(live, "blob:")) continue;

			const spec = subresourceSpecFor(client, el, attr);
			if (!spec) continue;

			const probeUrl = client.rewriteUrl(mirrored);
			if (!String_startsWith(probeUrl, client.context.prefix.href)) continue;

			if (live !== null) {
				client.attributes.raw.remove(el, attr);
			}
			if (spec.needsConnection && !new client.native.Node(el).isConnected) {
				setPending(el, attr, mirrored, spec);
			} else {
				startSubresourceFetch(client, controlled, el, attr, mirrored, spec);
			}
		}
	};

	if (what === 1) handleElement(clone as Element);

	const container =
		what === 1
			? new client.native.Element(clone)
			: what === 9
				? new client.native.Document(clone)
				: new client.native.DocumentFragment(clone);
	const found: NodeListOf<Element> =
		container.querySelectorAll(SUBRESOURCE_SELECTOR);
	for (let i = 0; i < found.length; i++) {
		handleElement(found[i]);
	}
}

function cleanupDisconnectedSubtree(client: ScramjetClient, root: Node): void {
	const nNode = new client.native.Node(root);
	const what = nNode.nodeType;
	if (what !== 1 && what !== 11) return;

	const cleanupElement = (el: Element) => {
		if (new client.native.Node(el).isConnected) return;
		for (let i = 0; i < RELAY_ATTRS.length; i++) {
			cancelSubresourceRelay(client, el, RELAY_ATTRS[i]);
		}
	};

	if (what === 1) cleanupElement(root as Element);

	const container =
		what === 1
			? new client.native.Element(root)
			: new client.native.DocumentFragment(root);
	const found: NodeListOf<Element> =
		container.querySelectorAll(SUBRESOURCE_SELECTOR);
	for (let i = 0; i < found.length; i++) {
		cleanupElement(found[i]);
	}
}

/**
 * Resets uncontrolled-document relay state after `document.open()` replaces the
 * document's contents and clears its window event listeners.
 */
export function resetUncontrolledDocument(
	client: ScramjetClient,
	doc: Document,
): void {
	documentScriptQueues.delete(doc);
	const prev = observedDocuments.get(doc);
	if (prev) {
		try {
			prev.disconnect();
		} catch {
			// ignore
		}
		observedDocuments.delete(doc);
	}
	pagehideClients.delete(client);
	if (!client.isControlled) {
		observeUncontrolledDocument(client, client.global as Self);
	}
}

/**
 * Installs a lightweight native observer on an uncontrolled document so
 * subresource elements parsed from `srcdoc` / `document.write` markup are
 * relayed immediately as they enter the DOM, and blob URLs are revoked on
 * disconnect or `pagehide`. Idempotent per Document.
 */
export function observeUncontrolledDocument(
	client: ScramjetClient,
	self: Self,
): void {
	if (client.isControlled) return;
	if (!client.controlledClient()) return;

	const doc = self.document;
	if (!doc) return;
	if (observedDocuments.has(doc)) return;

	activateSubresourcesInSubtree(client, doc);

	if (!pagehideClients.has(client)) {
		pagehideClients.set(client, true);
		new client.native.EventTarget(self).addEventListener(
			"pagehide",
			(event: PageTransitionEvent) => {
				if (!event.isTrusted || event.persisted) return;
				const blobs = clientTrackedBlobs.get(client);
				if (!blobs || blobs.size === 0) return;
				const urls: string[] = [];
				blobs.forEach((u) => {
					urls[urls.length] = u;
				});
				blobs.clear();
				for (let i = 0; i < urls.length; i++) {
					revokeBlobUrl(client, urls[i]);
				}
			},
		);
	}

	const NativeMO = new client.native.window(self).MutationObserver;
	if (typeof NativeMO !== "function") return;

	const observer = new NativeMO((records: MutationRecord[]) => {
		for (let i = 0; i < records.length; i++) {
			const removed = records[i].removedNodes;
			for (let j = 0; j < removed.length; j++) {
				cleanupDisconnectedSubtree(client, removed[j]);
			}
			const added = records[i].addedNodes;
			for (let j = 0; j < added.length; j++) {
				activateSubresourcesInSubtree(client, added[j]);
			}
		}
	});
	try {
		observer.observe(doc, { childList: true, subtree: true });
		observedDocuments.set(doc, observer);
	} catch {
		// document not observable yet
	}
}
