import type { ScramjetClient } from "./client";
import { _WeakMap } from "@/shared/snapshot";

/**
 * The live {@link ScramjetClient} for each global scope (and its document) this
 * bundle installed into.
 *
 * Uses the hardened `_WeakMap` so page mutations to `WeakMap.prototype` cannot
 * observe or hijack lookups, and never publishes `ScramjetClient` onto any
 * global, symbol, or DOM event channel. Cross-bundle lookups go through the
 * controller `Frame`'s embedder-realm registry instead.
 */
const clients = new _WeakMap<object, ScramjetClient>();

/** Records the client for a global scope (or its document). */
export function setClient(key: object, client: ScramjetClient) {
	if (!key || (typeof key !== "object" && typeof key !== "function")) return;
	clients.set(key, client);
}

/** The client installed in this bundle for a global scope (or its document). */
export function getClient(key: object): ScramjetClient | undefined {
	if (!key || (typeof key !== "object" && typeof key !== "function")) {
		return undefined;
	}
	return clients.get(key);
}

/** Whether a client is installed in this bundle for a global scope (or its document). */
export function hasClient(key: object): boolean {
	return getClient(key) !== undefined;
}
