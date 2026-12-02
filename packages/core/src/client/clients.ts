import type { ScramjetClient } from "./client";

// Captured at module load, before any page script runs, so a page cannot swap
// `WeakMap` out from under the registry.
// eslint-disable-next-line scramjet-core/no-globals
const NativeWeakMap = globalThis.WeakMap;

/**
 * The live {@link ScramjetClient} for each global scope (and its document) this
 * bundle installed into.
 *
 * Kept in module scope rather than on the global under a registered symbol so
 * that realm mode adds zero properties and zero symbols to the guest `window`
 * or `document`.
 */
const clients = new NativeWeakMap<object, ScramjetClient>();

/** Records the client for a global scope (or its document). */
export function setClient(key: object, client: ScramjetClient) {
	clients.set(key, client);
}

/** The client this bundle installed for a global scope (or its document), if any. */
export function getClient(key: object): ScramjetClient | undefined {
	return clients.get(key);
}

/** Whether this bundle installed a client for a global scope (or its document). */
export function hasClient(key: object): boolean {
	return clients.has(key);
}
