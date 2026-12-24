import type { ScramjetClient } from "./client";
import type { RawHeaders } from "@mercuryworkshop/proxy-transports";
import {
	Math_random,
	Number_toString,
	Object_create,
	Object_getOwnPropertyDescriptor,
	Object_getPrototypeOf,
	Reflect_apply,
	_Uint8Array,
	_WeakMap,
} from "@/shared/snapshot";

export type DocumentHandoffPayload = {
	initHeaders: RawHeaders;
	referrer?: string;
	cookies?: string;
	nonce?: string;
};

// Captured at module load, before any page script runs, so a page cannot swap
// `CustomEvent`, its `detail` getter, `EventTarget`, or `Event` methods out
// from under the registry.
/* eslint-disable scramjet-core/no-globals */
const NativeCustomEvent =
	typeof globalThis.CustomEvent === "function" ? globalThis.CustomEvent : null;
const NativeCustomEventDetailGet =
	typeof globalThis.CustomEvent === "function"
		? (Object_getOwnPropertyDescriptor(
				globalThis.CustomEvent.prototype,
				"detail",
			)?.get ?? null)
		: null;
const NativeEventTargetAdd =
	typeof globalThis.EventTarget === "function"
		? globalThis.EventTarget.prototype.addEventListener
		: null;
const NativeEventTargetDispatch =
	typeof globalThis.EventTarget === "function"
		? globalThis.EventTarget.prototype.dispatchEvent
		: null;
const NativeEventPreventDefault =
	typeof globalThis.Event === "function"
		? globalThis.Event.prototype.preventDefault
		: null;
const NativeEventStopImmediate =
	typeof globalThis.Event === "function"
		? globalThis.Event.prototype.stopImmediatePropagation
		: null;
const NativeCrypto =
	typeof globalThis.crypto === "object" && globalThis.crypto !== null
		? globalThis.crypto
		: null;
const NativeGetRandomValues =
	NativeCrypto && typeof NativeCrypto.getRandomValues === "function"
		? NativeCrypto.getRandomValues
		: null;
/* eslint-enable scramjet-core/no-globals */

function randomSecret(): string {
	if (NativeCrypto && NativeGetRandomValues) {
		const bytes = new _Uint8Array(16);
		Reflect_apply(NativeGetRandomValues, NativeCrypto, [bytes]);
		let out = "";
		for (let i = 0; i < bytes.length; i++) {
			const hex = Number_toString(bytes[i], 16);
			out += hex.length === 1 ? "0" + hex : hex;
		}
		return out;
	}
	return (
		Number_toString(Math_random(), 36).slice(2) +
		Number_toString(Math_random(), 36).slice(2)
	);
}

/**
 * Builds a null-prototype `CustomEventInit` with all dictionary keys present
 * as own properties so WebIDL conversion never consults `Object.prototype`.
 */
function makeEventInit(detail: object, cancelable: boolean): CustomEventInit {
	const init = Object_create(null) as Record<string, unknown>;
	init.bubbles = false;
	init.cancelable = cancelable;
	init.composed = false;
	init.detail = detail;
	return init as CustomEventInit;
}

function readNullProtoDetail(ev: Event): Record<string, unknown> | null {
	if (!NativeCustomEventDetailGet) return null;
	try {
		const detail = Reflect_apply(NativeCustomEventDetailGet, ev, []);
		if (
			detail !== null &&
			typeof detail === "object" &&
			Object_getPrototypeOf(detail) === null
		) {
			return detail as Record<string, unknown>;
		}
	} catch {
		// not a genuine CustomEvent
	}
	return null;
}

/**
 * The live {@link ScramjetClient} for each global scope (and its document) this
 * bundle installed into.
 *
 * Uses the hardened `_WeakMap` so page mutations to `WeakMap.prototype` cannot
 * observe or hijack lookups, and never publishes `ScramjetClient` onto any
 * global or symbol. Cross-bundle lookups happen only at boot via a private
 * token-authenticated event channel; reused-window handoffs use a separate
 * strictly one-way channel that never returns a client reference.
 */
const clients = new _WeakMap<object, ScramjetClient>();
const boundLookupTargets = new _WeakMap<object, true>();
const boundHandoffTargets = new _WeakMap<object, true>();

let lookupChannel: { eventType: string; secret: string } | null = null;
let handoffChannel: { eventType: string; secret: string } | null = null;

/**
 * Configures the private cross-bundle boot lookup and one-way document handoff
 * channels for this runtime. Never falls back to predictable values like the
 * proxy prefix; generates CSPRNG tokens when none are supplied.
 */
export function setClientLookupSecret(
	lookupSecret?: string,
	handoffSecret?: string,
): void {
	if (!lookupChannel) {
		const secret = lookupSecret || randomSecret();
		lookupChannel = {
			eventType: `__sj_c_${secret}`,
			secret,
		};
	}
	if (!handoffChannel) {
		const secret = handoffSecret || randomSecret();
		handoffChannel = {
			eventType: `__sj_d_${secret}`,
			secret,
		};
	}
}

/** Records the client for a global scope (or its document). */
export function setClient(
	key: object,
	client: ScramjetClient,
	isGlobal = false,
) {
	clients.set(key, client);
	if (!NativeEventTargetAdd || typeof key !== "object" || key === null) {
		return;
	}

	if (lookupChannel && !boundLookupTargets.has(key)) {
		const { eventType, secret } = lookupChannel;
		try {
			Reflect_apply(NativeEventTargetAdd, key, [
				eventType,
				(ev: Event) => {
					const detail = readNullProtoDetail(ev);
					if (detail && detail.t === secret) {
						detail.c = client;
						if (NativeEventStopImmediate) {
							Reflect_apply(NativeEventStopImmediate, ev, []);
						}
					}
				},
				true,
			]);
			boundLookupTargets.set(key, true);
		} catch {
			// non-EventTarget key; WeakMap lookup still handles same-bundle access
		}
	}

	if (isGlobal && handoffChannel && !boundHandoffTargets.has(key)) {
		const { eventType, secret } = handoffChannel;
		try {
			Reflect_apply(NativeEventTargetAdd, key, [
				eventType,
				(ev: Event) => {
					const detail = readNullProtoDetail(ev);
					if (detail && detail.t === secret && detail.s) {
						if (NativeEventPreventDefault) {
							Reflect_apply(NativeEventPreventDefault, ev, []);
						}
						if (NativeEventStopImmediate) {
							Reflect_apply(NativeEventStopImmediate, ev, []);
						}
						client.syncDocumentInit(detail.s as DocumentHandoffPayload);
					}
				},
				true,
			]);
			boundHandoffTargets.set(key, true);
		} catch {
			// non-EventTarget key
		}
	}
}

/**
 * The client installed in this bundle for a global scope (or its document).
 * Never dispatches events on live targets; post-boot cross-bundle lookups go
 * through the shared `SingletonBox` joined at boot.
 */
export function getClient(key: object): ScramjetClient | undefined {
	if (!key || (typeof key !== "object" && typeof key !== "function")) {
		return undefined;
	}
	return clients.get(key);
}

/**
 * Boot-only cross-bundle client lookup. Checks the local hardened WeakMap
 * first, then queries another bundle's listener on `key` using a null-prototype
 * `CustomEvent` so neither `Object.prototype` nor `CustomEvent.prototype.detail`
 * getters can intercept the exchange.
 */
export function getClientCrossBundle(key: object): ScramjetClient | undefined {
	if (!key || (typeof key !== "object" && typeof key !== "function")) {
		return undefined;
	}
	const cached = clients.get(key);
	if (cached) return cached;

	if (lookupChannel && NativeCustomEvent && NativeEventTargetDispatch) {
		try {
			const detail = Object_create(null) as {
				t: string;
				c: ScramjetClient | null;
			};
			detail.t = lookupChannel.secret;
			detail.c = null;
			const ev = new NativeCustomEvent(
				lookupChannel.eventType,
				makeEventInit(detail, false),
			);
			Reflect_apply(NativeEventTargetDispatch, key, [ev]);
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

/**
 * Delivers newly navigated document init to a reused Window's existing client
 * without ever pulling the `ScramjetClient` instance across bundle boundaries.
 * Returns `true` if an existing client handled the document reuse.
 */
export function dispatchDocumentHandoff(
	key: object,
	payload: DocumentHandoffPayload,
): boolean {
	if (!key || (typeof key !== "object" && typeof key !== "function")) {
		return false;
	}
	const local = clients.get(key);
	if (local) {
		local.syncDocumentInit(payload);
		return true;
	}
	if (handoffChannel && NativeCustomEvent && NativeEventTargetDispatch) {
		try {
			const detail = Object_create(null) as {
				t: string;
				s: DocumentHandoffPayload;
			};
			detail.t = handoffChannel.secret;
			detail.s = payload;
			const ev = new NativeCustomEvent(
				handoffChannel.eventType,
				makeEventInit(detail, true),
			);
			return !Reflect_apply(NativeEventTargetDispatch, key, [ev]);
		} catch {
			// not an EventTarget
		}
	}
	return false;
}

/** Whether a client is installed in this bundle for a global scope (or its document). */
export function hasClient(key: object): boolean {
	return getClient(key) !== undefined;
}
