import { ScramjetClient } from "@client/index";
import {
	Object_getOwnPropertyDescriptor,
	Reflect_apply,
	Reflect_construct,
	String,
	String_endsWith,
	String_toLowerCase,
	_URL,
	_WeakMap,
} from "@/shared/snapshot";

const virtualBuses = new _WeakMap<object, EventTarget>();
const realmEventTarget = new _WeakMap<ScramjetClient, typeof EventTarget>();
const nativeControllerGetter = new _WeakMap<
	ScramjetClient,
	(this: unknown) => unknown
>();
const readyByContainer = new _WeakMap<
	object,
	Promise<ServiceWorkerRegistration>
>();

function isSecureVirtualOrigin(client: ScramjetClient): boolean {
	const origin = client.siteOrigin;
	if (origin === null || origin === "null") {
		// Sandboxed / opaque origins still expose Navigator.prototype.serviceWorker on HTTPS
		// frames and throw SecurityError on read; only plaintext http: omits [SecureContext].
		const proto = client.url.protocol;

		return proto !== "http:";
	}
	try {
		const parsed = new _URL(origin);
		if (parsed.protocol === "https:") return true;
		if (parsed.protocol !== "http:") return false;
		const host = String_toLowerCase(parsed.hostname);

		return (
			host === "localhost" ||
			host === "127.0.0.1" ||
			host === "[::1]" ||
			String_endsWith(host, ".localhost")
		);
	} catch {
		return false;
	}
}

/**
 * Fast, non-throwing check for EventTarget hot paths: uses `box.instanceof` first
 * so non-container receivers never construct/throw a TypeError, then verifies the
 * real C++ WebIDL brand with the snapshotted native `controller` getter.
 */
export function isServiceWorkerContainer(
	client: ScramjetClient,
	value: unknown,
): value is ServiceWorkerContainer {
	if (!value || typeof value !== "object") return false;
	if (!client.box.instanceof(value, "ServiceWorkerContainer")) return false;
	const getter = nativeControllerGetter.get(client);
	if (!getter) return true;
	try {
		Reflect_apply(getter, value, []);

		return true;
	} catch {
		return false;
	}
}

export function virtualServiceWorkerBus(
	client: ScramjetClient,
	container: object,
): EventTarget {
	let bus = virtualBuses.get(container);
	if (!bus) {
		const NativeEventTarget =
			realmEventTarget.get(client) ??
			(client.global as unknown as { EventTarget: typeof EventTarget })
				.EventTarget;
		bus = Reflect_construct(NativeEventTarget, []) as EventTarget;
		virtualBuses.set(container, bus);
	}

	return bus;
}

export default function (client: ScramjetClient, self: Self) {
	realmEventTarget.set(
		client,
		(self as unknown as { EventTarget: typeof EventTarget }).EventTarget,
	);

	const navProto = self.Navigator?.prototype;
	const swProto = self.ServiceWorkerContainer?.prototype;
	const secure = isSecureVirtualOrigin(client);

	// Always capture the native controller getter and install ServiceWorkerContainer traps
	// even on insecure http: origins (defence in depth if a container ever crosses realms).
	if (swProto) {
		const rawControllerGet = Object_getOwnPropertyDescriptor(
			swProto,
			"controller",
		)?.get;
		if (typeof rawControllerGet === "function") {
			nativeControllerGetter.set(client, rawControllerGet);
		}
	}

	if (navProto && "serviceWorker" in navProto) {
		if (!secure) {
			const desc = Object_getOwnPropertyDescriptor(navProto, "serviceWorker");
			if (desc && desc.configurable) {
				delete (navProto as unknown as Record<string, unknown>).serviceWorker;
			}
		} else {
			client.RawTrap(
				navProto,
				"serviceWorker",
				{
					get(ctx) {
						const container = ctx.get();
						if (
							client.sandboxedOrigin ||
							client.siteOrigin === null ||
							client.siteOrigin === "null"
						) {
							throw client.errors.domException("SecurityError", {
								read: "serviceWorker",
								on: "Navigator",
								detail: "The operation is insecure.",
							});
						}

						return container;
					},
				},
				"Navigator.prototype.serviceWorker",
			);
		}
	}

	if (swProto) {
		const RealmPromise = client.global.Promise;
		const RealmPromise_resolve = RealmPromise.resolve;
		const RealmPromise_reject = RealmPromise.reject;
		const RealmTypeError = client.global.TypeError;
		const resolveWith = <T>(value: T): Promise<T> =>
			Reflect_apply(RealmPromise_resolve, RealmPromise, [value]) as Promise<T>;
		const rejectWith = (reason: unknown): Promise<never> =>
			Reflect_apply(RealmPromise_reject, RealmPromise, [
				reason,
			]) as Promise<never>;

		const assertContainer = (receiver: unknown): ServiceWorkerContainer => {
			if (!isServiceWorkerContainer(client, receiver)) {
				throw client.errors.illegalInvocation();
			}

			return receiver;
		};

		client.RawTrap(
			swProto,
			"controller",
			{
				get(ctx) {
					void ctx.get();

					return null;
				},
			},
			"ServiceWorkerContainer.prototype.controller",
		);

		client.RawTrap(
			swProto,
			"ready",
			{
				get(ctx) {
					void ctx.get();
					// eslint-disable-next-line scramjet-core/no-poisoned-ctx-value
					const container = ctx.this as object;
					let cached = readyByContainer.get(container);
					if (!cached) {
						cached = Reflect_construct(RealmPromise, [
							() => {},
						]) as Promise<ServiceWorkerRegistration>;
						readyByContainer.set(container, cached);
					}

					return cached;
				},
			},
			"ServiceWorkerContainer.prototype.ready",
		);

		client.RawProxy(
			swProto,
			"register",
			{
				apply(ctx) {
					// eslint-disable-next-line scramjet-core/no-poisoned-ctx-value
					if (!isServiceWorkerContainer(client, ctx.this)) {
						return ctx.return(rejectWith(client.errors.illegalInvocation()));
					}
					if (ctx.args.length < 1) {
						return ctx.return(
							rejectWith(
								client.errors.arity({
									execute: "register",
									on: "ServiceWorkerContainer",
									required: 1,
									present: 0,
								}),
							),
						);
					}

					// Coerce arguments outside URL parsing so a throwing page toString() rejects as-is
					let rawScript: string;
					let rawScope: string | undefined;
					try {
						rawScript = String(ctx.args[0]);
						// eslint-disable-next-line scramjet-core/no-poisoned-ctx-value
						const opts = ctx.args[1] as { scope?: unknown } | undefined;
						// eslint-disable-next-line scramjet-core/no-poisoned-ctx-value
						if (opts && typeof opts === "object" && opts.scope !== undefined) {
							rawScope = String(opts.scope);
						}
					} catch (err) {
						return ctx.return(rejectWith(err));
					}

					let scriptUrl: URL;
					let scopeUrl: URL;
					try {
						scriptUrl = new _URL(rawScript, client.meta.base);
						scopeUrl =
							rawScope !== undefined
								? new _URL(rawScope, client.meta.base)
								: new _URL("./", scriptUrl);
					} catch {
						return ctx.return(
							rejectWith(
								client.errors.typeError({
									execute: "register",
									on: "ServiceWorkerContainer",
									detail: "Invalid URL",
								}),
							),
						);
					}

					const siteOrigin = client.siteOrigin;
					if (
						!siteOrigin ||
						siteOrigin === "null" ||
						scriptUrl.origin !== siteOrigin ||
						scopeUrl.origin !== siteOrigin
					) {
						return ctx.return(
							rejectWith(
								client.errors.domException("SecurityError", {
									execute: "register",
									on: "ServiceWorkerContainer",
									detail: `The origin of the provided scriptURL ('${scriptUrl.origin}') does not match the current origin ('${siteOrigin ?? "null"}').`,
								}),
							),
						);
					}

					return ctx.return(
						rejectWith(
							Reflect_construct(RealmTypeError, [
								`Failed to register a ServiceWorker for scope ('${scopeUrl.href}') with script ('${scriptUrl.href}'): Failed to fetch`,
							]),
						),
					);
				},
			},
			"ServiceWorkerContainer.prototype.register",
		);

		client.RawProxy(
			swProto,
			"getRegistration",
			{
				apply(ctx) {
					// eslint-disable-next-line scramjet-core/no-poisoned-ctx-value
					if (!isServiceWorkerContainer(client, ctx.this)) {
						return ctx.return(rejectWith(client.errors.illegalInvocation()));
					}

					return ctx.return(resolveWith(undefined));
				},
			},
			"ServiceWorkerContainer.prototype.getRegistration",
		);

		client.RawProxy(
			swProto,
			"getRegistrations",
			{
				apply(ctx) {
					// eslint-disable-next-line scramjet-core/no-poisoned-ctx-value
					if (!isServiceWorkerContainer(client, ctx.this)) {
						return ctx.return(rejectWith(client.errors.illegalInvocation()));
					}

					return ctx.return(resolveWith([]));
				},
			},
			"ServiceWorkerContainer.prototype.getRegistrations",
		);

		client.RawProxy(
			swProto,
			"startMessages",
			{
				apply(ctx) {
					// eslint-disable-next-line scramjet-core/no-poisoned-ctx-value
					assertContainer(ctx.this);

					return ctx.return(undefined);
				},
			},
			"ServiceWorkerContainer.prototype.startMessages",
		);

		const handlerEntries = [
			["oncontrollerchange", "controllerchange"],
			["onmessage", "message"],
			["onmessageerror", "messageerror"],
		] as const;
		for (let i = 0; i < handlerEntries.length; i++) {
			const prop = handlerEntries[i][0];
			const eventName = handlerEntries[i][1];
			if (!(prop in swProto)) continue;
			const stored = new _WeakMap<object, EventListener | null>();
			const bound = new _WeakMap<object, EventListener | null>();
			client.RawTrap(
				swProto,
				prop,
				{
					get(ctx) {
						// eslint-disable-next-line scramjet-core/no-poisoned-ctx-value
						const container = assertContainer(ctx.this);

						return stored.get(container) ?? null;
					},
					set(ctx, value: unknown) {
						// eslint-disable-next-line scramjet-core/no-poisoned-ctx-value
						const container = assertContainer(ctx.this);
						const bus = virtualServiceWorkerBus(client, container);
						const nativeBus = new client.native.EventTarget(bus);
						const prev = bound.get(container);
						if (prev) {
							nativeBus.removeEventListener(eventName, prev);
							bound.set(container, null);
						}
						if (typeof value === "function") {
							const fn = value as EventListener;
							stored.set(container, fn);
							const wrapper: EventListener = (ev) => {
								Reflect_apply(fn, container, [ev]);
							};
							bound.set(container, wrapper);
							nativeBus.addEventListener(eventName, wrapper);
						} else {
							stored.set(container, null);
						}
					},
				},
				`ServiceWorkerContainer.prototype.${prop}`,
			);
		}
	}

	// Hide [SecureContext] ServiceWorker interfaces on insecure http: origins
	if (!secure) {
		const secureGlobals = [
			"ServiceWorkerContainer",
			"ServiceWorker",
			"ServiceWorkerRegistration",
		];
		for (let i = 0; i < secureGlobals.length; i++) {
			const name = secureGlobals[i];
			const desc = Object_getOwnPropertyDescriptor(self, name);
			if (desc && desc.configurable) {
				delete (self as unknown as Record<string, unknown>)[name];
			}
		}
	}
}
