import type { ScramjetClient } from "./client";

// Captured at module load, before any page script runs, so a page cannot swap
// `WeakMap`, `CustomEvent`, or `EventTarget` methods out from under the registry.
/* eslint-disable scramjet-core/no-globals */
const NativeWeakMap = globalThis.WeakMap;
const NativeReflectApply = globalThis.Reflect.apply;
const NativeCustomEvent =
	typeof globalThis.CustomEvent === "function" ? globalThis.CustomEvent : null;
const NativeEventTargetAdd =
	typeof globalThis.EventTarget === "function"
		? globalThis.EventTarget.prototype.addEventListener
		: null;
const NativeEventTargetDispatch =
	typeof globalThis.EventTarget === "function"
		? globalThis.EventTarget.prototype.dispatchEvent
		: null;
const NativeEventStopImmediate =
	typeof globalThis.Event === "function"
		? globalThis.Event.prototype.stopImmediatePropagation
		: null;
/* eslint-enable scramjet-core/no-globals */

/**
 * The live {@link ScramjetClient} for each global scope (and its document) this
 * bundle installed into.
 *
 * Kept in module scope rather than on the global under a symbol so that neither
 * `Symbol.for(...)` nor `new Proxy(window, { getOwnPropertyDescriptor })` can
 * ever discover or extract `ScramjetClient` from page code. Cross-bundle lookups
 * across same-origin frames and popups use a private, token-authenticated native
 * `CustomEvent` channel whose event name and token never appear on any global.
 */
const clients = new NativeWeakMap<object, ScramjetClient>();
const boundTargets = new NativeWeakMap<object, true>();

let activeChannel: { eventType: string; secret: string } | null = null;

/** Configures the private cross-bundle client lookup channel for this runtime. */
export function setClientLookupSecret(secret: string): void {
	if (!secret) return;
	if (!activeChannel) {
		activeChannel = {
			eventType: `__sj_c_${secret}`,
			secret,
		};
	}
}

/** Records the client for a global scope (or its document). */
export function setClient(key: object, client: ScramjetClient) {
	clients.set(key, client);
	if (
		activeChannel &&
		NativeEventTargetAdd &&
		!boundTargets.has(key) &&
		typeof key === "object" &&
		key !== null
	) {
		const { eventType, secret } = activeChannel;
		try {
			NativeReflectApply(NativeEventTargetAdd, key, [
				eventType,
				(ev: Event) => {
					const detail = (ev as CustomEvent)?.detail;
					if (detail && detail.t === secret) {
						detail.c = client;
						if (NativeEventStopImmediate) {
							NativeReflectApply(NativeEventStopImmediate, ev, []);
						}
					}
				},
				true,
			]);
			boundTargets.set(key, true);
		} catch {
			// non-EventTarget key; WeakMap lookup still handles same-bundle access
		}
	}
}

/**
 * The client installed for a global scope (or its document), resolving across
 * separate bundle copies via the private token-authenticated event channel and
 * caching the result in the local WeakMap.
 */
export function getClient(key: object): ScramjetClient | undefined {
	if (!key || (typeof key !== "object" && typeof key !== "function")) {
		return undefined;
	}
	const cached = clients.get(key);
	if (cached) return cached;

	if (activeChannel && NativeCustomEvent && NativeEventTargetDispatch) {
		try {
			const detail: { t: string; c: ScramjetClient | null } = {
				t: activeChannel.secret,
				c: null,
			};
			const ev = new NativeCustomEvent(activeChannel.eventType, { detail });
			NativeReflectApply(NativeEventTargetDispatch, key, [ev]);
			if (detail.c) {
				clients.set(key, detail.c);
				return detail.c;
			}
		} catch {
			// cross-origin Window or non-EventTarget object
		}
	}

	return undefined;
}

/** Whether a client is installed for a global scope (or its document). */
export function hasClient(key: object): boolean {
	return getClient(key) !== undefined;
}
