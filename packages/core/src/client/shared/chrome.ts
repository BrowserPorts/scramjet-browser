// Keep standard Chromium APIs intact so feature-detection fingerprints match stock Chrome.
// Permission-scoped hardware/sensor APIs are neutered (in both windows and workers) so proxied
// sites sharing one host origin cannot enumerate, request, or receive events for devices granted
// to the shell or another proxied site.
// APIs that expose raw proxy URLs without full interception yet (Presentation, Navigation) stay removed.

import { iswindow } from "@client/entry";
import { ScramjetClient } from "@client/index";
import {
	Function_hasInstance,
	Object_getOwnPropertyDescriptor,
	Reflect_apply,
	Reflect_construct,
	String_split,
	_WeakMap,
} from "@/shared/snapshot";

const deviceBuses = new _WeakMap<object, EventTarget>();
const deviceRealmEventTarget = new _WeakMap<
	ScramjetClient,
	typeof EventTarget
>();
const nativeHidBrandGetter = new _WeakMap<
	ScramjetClient,
	(this: unknown) => unknown
>();
const nativeBluetoothBrandGetter = new _WeakMap<
	ScramjetClient,
	(this: unknown) => unknown
>();

function checkBrandWithGetter(
	getter: ((this: unknown) => unknown) | undefined,
	ctor: unknown,
	value: unknown,
): boolean {
	if (!value || typeof value !== "object") return false;
	if (getter) {
		try {
			Reflect_apply(getter, value, []);

			return true;
		} catch {
			return false;
		}
	}

	return typeof ctor === "function" && Function_hasInstance(ctor, value);
}

/** Fast non-throwing check for EventTarget hot paths (HID / Bluetooth). */
export function isNeuteredDeviceTarget(
	client: ScramjetClient,
	value: unknown,
): boolean {
	if (!value || typeof value !== "object") return false;
	if (client.box.instanceof(value, "HID")) {
		const getter = nativeHidBrandGetter.get(client);
		if (!getter) return true;
		try {
			Reflect_apply(getter, value, []);

			return true;
		} catch {
			return false;
		}
	}
	if (client.box.instanceof(value, "Bluetooth")) {
		const getter = nativeBluetoothBrandGetter.get(client);
		if (!getter) return true;
		try {
			Reflect_apply(getter, value, []);

			return true;
		} catch {
			return false;
		}
	}

	return false;
}

export function virtualDeviceBus(
	client: ScramjetClient,
	target: object,
): EventTarget {
	let bus = deviceBuses.get(target);
	if (!bus) {
		const NativeEventTarget =
			deviceRealmEventTarget.get(client) ??
			(client.global as unknown as { EventTarget: typeof EventTarget })
				.EventTarget;
		bus = Reflect_construct(NativeEventTarget, []) as EventTarget;
		deviceBuses.set(target, bus);
	}

	return bus;
}

// type self as any here, most of these are not defined in the types
export default function (client: ScramjetClient, self: any) {
	const del = (name: string) => {
		const path = String_split(name, ".");
		const prop = path[path.length - 1];
		let target = self;
		for (let i = 0; i < path.length - 1; i++) target = target?.[path[i]];
		if (target && prop in target) delete target[prop];
	};

	deviceRealmEventTarget.set(
		client,
		(self as unknown as { EventTarget: typeof EventTarget }).EventTarget,
	);

	const RealmPromise = client.global.Promise;
	const RealmPromise_resolve = RealmPromise.resolve;
	const RealmPromise_reject = RealmPromise.reject;
	const resolveWith = <T>(value: T): Promise<T> =>
		Reflect_apply(RealmPromise_resolve, RealmPromise, [value]) as Promise<T>;
	const rejectWith = (reason: unknown): Promise<never> =>
		Reflect_apply(RealmPromise_reject, RealmPromise, [
			reason,
		]) as Promise<never>;

	const virtualizeOnHandler = (
		proto: object,
		prop: string,
		eventName: string,
		ifaceName: string,
		brandCheck: (receiver: unknown) => boolean,
	) => {
		if (!(prop in proto)) return;
		const stored = new _WeakMap<object, EventListener | null>();
		const bound = new _WeakMap<object, EventListener | null>();
		client.RawTrap(
			proto,
			prop,
			{
				get(ctx) {
					// eslint-disable-next-line scramjet-core/no-poisoned-ctx-value
					if (!brandCheck(ctx.this)) throw client.errors.illegalInvocation();

					// eslint-disable-next-line scramjet-core/no-poisoned-ctx-value
					return stored.get(ctx.this) ?? null;
				},
				set(ctx, value: unknown) {
					// eslint-disable-next-line scramjet-core/no-poisoned-ctx-value
					if (!brandCheck(ctx.this)) throw client.errors.illegalInvocation();
					const receiver = ctx.this as object;
					const bus = virtualDeviceBus(client, receiver);
					const nativeBus = new client.native.EventTarget(bus);
					const prev = bound.get(receiver);
					if (prev) {
						nativeBus.removeEventListener(eventName, prev);
						bound.set(receiver, null);
					}
					if (typeof value === "function") {
						const fn = value as EventListener;
						stored.set(receiver, fn);
						const wrapper: EventListener = (ev) => {
							Reflect_apply(fn, receiver, [ev]);
						};
						bound.set(receiver, wrapper);
						nativeBus.addEventListener(eventName, wrapper);
					} else {
						stored.set(receiver, null);
					}
				},
			},
			`${ifaceName}.prototype.${prop}`,
		);
	};

	// Neuter WebHID in both windows and workers so proxied sites cannot access host-origin devices
	const HIDCtor = self.HID;
	if (typeof HIDCtor === "function" && HIDCtor.prototype) {
		const rawHidGet = Object_getOwnPropertyDescriptor(
			HIDCtor.prototype,
			"onconnect",
		)?.get;
		if (typeof rawHidGet === "function") {
			nativeHidBrandGetter.set(client, rawHidGet);
		}
		const isHid = (receiver: unknown) =>
			checkBrandWithGetter(rawHidGet, HIDCtor, receiver);

		if ("getDevices" in HIDCtor.prototype) {
			client.RawProxy(
				HIDCtor.prototype,
				"getDevices",
				{
					apply(ctx) {
						// eslint-disable-next-line scramjet-core/no-poisoned-ctx-value
						if (!isHid(ctx.this)) {
							return ctx.return(rejectWith(client.errors.illegalInvocation()));
						}

						return ctx.return(resolveWith([]));
					},
				},
				"HID.prototype.getDevices",
			);
		}
		if ("requestDevice" in HIDCtor.prototype) {
			client.RawProxy(
				HIDCtor.prototype,
				"requestDevice",
				{
					apply(ctx) {
						// eslint-disable-next-line scramjet-core/no-poisoned-ctx-value
						if (!isHid(ctx.this)) {
							return ctx.return(rejectWith(client.errors.illegalInvocation()));
						}

						return ctx.return(
							rejectWith(
								client.errors.domException("SecurityError", {
									execute: "requestDevice",
									on: "HID",
									detail:
										'Access to the feature "hid" is disallowed by permissions policy.',
								}),
							),
						);
					},
				},
				"HID.prototype.requestDevice",
			);
		}
		virtualizeOnHandler(
			HIDCtor.prototype,
			"onconnect",
			"connect",
			"HID",
			isHid,
		);
		virtualizeOnHandler(
			HIDCtor.prototype,
			"ondisconnect",
			"disconnect",
			"HID",
			isHid,
		);
	}

	// Neuter Web Bluetooth so proxied sites cannot enumerate, request, or observe host-origin devices
	const BluetoothCtor = self.Bluetooth;
	if (typeof BluetoothCtor === "function" && BluetoothCtor.prototype) {
		const rawBtGet = Object_getOwnPropertyDescriptor(
			BluetoothCtor.prototype,
			"onavailabilitychanged",
		)?.get;
		if (typeof rawBtGet === "function") {
			nativeBluetoothBrandGetter.set(client, rawBtGet);
		}
		const isBt = (receiver: unknown) =>
			checkBrandWithGetter(rawBtGet, BluetoothCtor, receiver);

		if ("getAvailability" in BluetoothCtor.prototype) {
			client.RawProxy(
				BluetoothCtor.prototype,
				"getAvailability",
				{
					apply(ctx) {
						// eslint-disable-next-line scramjet-core/no-poisoned-ctx-value
						if (!isBt(ctx.this)) {
							return ctx.return(rejectWith(client.errors.illegalInvocation()));
						}

						return ctx.return(resolveWith(false));
					},
				},
				"Bluetooth.prototype.getAvailability",
			);
		}
		if ("getDevices" in BluetoothCtor.prototype) {
			client.RawProxy(
				BluetoothCtor.prototype,
				"getDevices",
				{
					apply(ctx) {
						// eslint-disable-next-line scramjet-core/no-poisoned-ctx-value
						if (!isBt(ctx.this)) {
							return ctx.return(rejectWith(client.errors.illegalInvocation()));
						}

						return ctx.return(resolveWith([]));
					},
				},
				"Bluetooth.prototype.getDevices",
			);
		}
		if ("requestDevice" in BluetoothCtor.prototype) {
			client.RawProxy(
				BluetoothCtor.prototype,
				"requestDevice",
				{
					apply(ctx) {
						// eslint-disable-next-line scramjet-core/no-poisoned-ctx-value
						if (!isBt(ctx.this)) {
							return ctx.return(rejectWith(client.errors.illegalInvocation()));
						}

						return ctx.return(
							rejectWith(
								client.errors.domException("SecurityError", {
									execute: "requestDevice",
									on: "Bluetooth",
									detail:
										'Access to the feature "bluetooth" is disallowed by permissions policy.',
								}),
							),
						);
					},
				},
				"Bluetooth.prototype.requestDevice",
			);
		}
		virtualizeOnHandler(
			BluetoothCtor.prototype,
			"onavailabilitychanged",
			"availabilitychanged",
			"Bluetooth",
			isBt,
		);
		virtualizeOnHandler(
			BluetoothCtor.prototype,
			"onadvertisementreceived",
			"advertisementreceived",
			"Bluetooth",
			isBt,
		);
	}

	// Neuter IdleDetector in both windows and workers so proxied sites cannot inherit host-origin idle permission
	const IdleDetectorCtor = self.IdleDetector;
	if (typeof IdleDetectorCtor === "function") {
		const rawIdleGet = IdleDetectorCtor.prototype
			? Object_getOwnPropertyDescriptor(IdleDetectorCtor.prototype, "userState")
					?.get
			: undefined;
		const isIdle = (receiver: unknown) =>
			checkBrandWithGetter(rawIdleGet, IdleDetectorCtor, receiver);

		if ("requestPermission" in IdleDetectorCtor) {
			client.RawProxy(
				IdleDetectorCtor,
				"requestPermission",
				{
					apply(ctx) {
						return ctx.return(resolveWith("denied"));
					},
				},
				"IdleDetector.requestPermission",
			);
		}
		if (IdleDetectorCtor.prototype && "start" in IdleDetectorCtor.prototype) {
			client.RawProxy(
				IdleDetectorCtor.prototype,
				"start",
				{
					apply(ctx) {
						// eslint-disable-next-line scramjet-core/no-poisoned-ctx-value
						if (!isIdle(ctx.this)) {
							return ctx.return(rejectWith(client.errors.illegalInvocation()));
						}

						return ctx.return(
							rejectWith(
								client.errors.domException("NotAllowedError", {
									execute: "start",
									on: "IdleDetector",
									detail: "Idle detection permission denied",
								}),
							),
						);
					},
				},
				"IdleDetector.prototype.start",
			);
		}
	}

	if (!iswindow) return;

	// Presentation API resolves relative URLs against the proxy base and reads them back
	del("Navigator.prototype.presentation");
	del("Presentation");
	del("PresentationConnection");
	del("PresentationReceiver");
	del("PresentationRequest");
	del("PresentationAvailability");
	del("PresentationConnectionAvailableEvent");
	del("PresentationConnectionCloseEvent");
	del("PresentationConnectionList");

	// Navigation API spans shared-origin history entries across proxied sites
	del("navigation");
	del("Navigation");
	del("NavigationPrecommitController");
	del("NavigateEvent");
	del("NavigationActivation");
	del("NavigationCurrentEntryChangeEvent");
	del("NavigationDestination");
	del("NavigationHistoryEntry");
	del("NavigationTransition");
}
