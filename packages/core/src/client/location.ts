import { ScramjetClient } from "@client/index";
import { serializeOriginKey } from "@client/shared/postmessage";
import { incumbentFor, interceptDepth } from "@client/shared/incumbency";
import { Tap } from "@/Tap";
import { iswindow } from "@client/entry";
import {
	Reflect_apply,
	Reflect_defineProperty,
	Reflect_deleteProperty,
	Reflect_get,
	Reflect_getOwnPropertyDescriptor,
	Reflect_has,
	Reflect_ownKeys,
	Object_setPrototypeOf,
	_Set,
	_URL,
	Object_defineProperty,
	Object_getOwnPropertyDescriptor,
	String,
	Symbol_toPrimitive,
	drain,
} from "@/shared/snapshot";

const URL_PROPS = new _Set([
	"protocol",
	"hash",
	"host",
	"hostname",
	"href",
	"origin",
	"pathname",
	"port",
	"search",
]);

const MAX_ANCESTOR_DEPTH = 64;

function parseArrayIndex(prop: string | symbol): number {
	if (typeof prop !== "string" || prop.length === 0) return -1;
	const n = +prop;
	if (n >= 0 && n <= 0xfffffffe && n >>> 0 === n && String(n) === prop) {
		return n;
	}
	return -1;
}

function collectAncestorOrigins(client: ScramjetClient): string[] {
	const origins: string[] = [];
	let current = client.parentFrame();
	let steps = 0;
	while (typeof current === "object" && steps < MAX_ANCESTOR_DEPTH) {
		origins[origins.length] = serializeOriginKey(current.originKey);
		current = current.parentFrame();
		steps++;
	}
	return origins;
}

function createAncestorOriginsProxy(
	client: ScramjetClient,
	real: DOMStringList,
	origins: string[],
): DOMStringList {
	const list = new Proxy(real, {
		get(target, prop, receiver) {
			const idx = parseArrayIndex(prop);
			if (idx !== -1) {
				return idx < origins.length ? origins[idx] : undefined;
			}
			return Reflect_get(target, prop, receiver);
		},
		has(target, prop) {
			const idx = parseArrayIndex(prop);
			if (idx !== -1) return idx < origins.length;
			return Reflect_has(target, prop);
		},
		ownKeys(target) {
			const keys: (string | symbol)[] = [];
			for (let i = 0; i < origins.length; i++) {
				keys[keys.length] = String(i);
			}
			const nativeKeys = Reflect_ownKeys(target);
			for (let i = 0; i < nativeKeys.length; i++) {
				const k = nativeKeys[i];
				if (parseArrayIndex(k) === -1) {
					keys[keys.length] = k;
				}
			}
			return keys;
		},
		getOwnPropertyDescriptor(target, prop) {
			const idx = parseArrayIndex(prop);
			if (idx !== -1) {
				if (idx < origins.length) {
					return {
						value: origins[idx],
						writable: false,
						enumerable: true,
						configurable: true,
					};
				}
				return undefined;
			}
			return Reflect_getOwnPropertyDescriptor(target, prop);
		},
		defineProperty(target, prop, desc) {
			if (parseArrayIndex(prop) !== -1) return false;
			return Reflect_defineProperty(target, prop, desc);
		},
		deleteProperty(target, prop) {
			const idx = parseArrayIndex(prop);
			if (idx !== -1) return idx >= origins.length;
			return Reflect_deleteProperty(target, prop);
		},
	});

	client.box.unproxy.set(list, real);
	client.box.ancestorLists.set(list, origins);
	return list;
}

export function createLocationProxy(client: ScramjetClient, self: GlobalThis) {
	const Location = iswindow ? self.Location : self.WorkerLocation;
	// location cannot be Proxy()d
	const fakeLocation: any = {};
	Object_setPrototypeOf(fakeLocation, Location.prototype);

	const wrapFn = <T extends (...args: any[]) => any>(
		nativeFn: T,
		apply: (target: T, that: any, args: any[]) => any,
	): T => {
		const proxy = new Proxy(nativeFn, { apply });
		client.box.unproxy.set(proxy, nativeFn);
		return proxy;
	};

	const defineUrlProp = (prop: string, native: PropertyDescriptor): void => {
		const desc: PropertyDescriptor = {
			configurable: false,
			enumerable: native.enumerable ?? true,
		};
		if (native.get) {
			desc.get = wrapFn(native.get, (target, that, args) => {
				if (that !== fakeLocation) {
					return Reflect_apply(target, that, args);
				}
				return client.url[prop as keyof URL];
			});
		}
		if (native.set) {
			desc.set = wrapFn(native.set, (target, that, args) => {
				if (that !== fakeLocation) {
					return Reflect_apply(target, that, args);
				}
				if (prop === "href") {
					// special case
					client.url = args[0];
					return;
				}
				if (prop === "hash") {
					// the real URL's fragment is the site's, as it was written
					// (see `rewriteUrl`), so the native setter's own steps are
					// the right ones - including doing nothing at all when the
					// fragment is unchanged
					const conceal = client.facadeBridge?.concealFragment;
					const rawHash = args[0];
					self.location.hash =
						conceal && typeof rawHash !== "symbol"
							? conceal(String(rawHash))
							: rawHash;
					Tap.dispatch(
						client.hooks.lifecycle.navigate,
						{
							type: "hashchange",
						},
						{
							url: client.url.href,
						},
					);
					return;
				}
				const url = new _URL(client.url.href);
				(url as any)[prop] = args[0];
				client.url = url;
			});
		}
		Object_defineProperty(fakeLocation, prop, desc);
	};

	const defineMethod = (
		prop: string | symbol,
		native: PropertyDescriptor,
	): void => {
		const nativeFn = native.value;
		if (typeof nativeFn !== "function") return;

		if (prop === "valueOf") {
			// Natively location.valueOf === Object.prototype.valueOf, which
			// already returns `this` without needing a Proxy wrapper.
			Object_defineProperty(fakeLocation, prop, {
				value: nativeFn,
				writable: false,
				enumerable: native.enumerable ?? true,
				configurable: false,
			});
			return;
		}

		let proxy: any;
		if (prop === "toString") {
			proxy = wrapFn(nativeFn, (target, that, args) => {
				if (that !== fakeLocation) {
					return Reflect_apply(target, that, args);
				}
				return client.url.href;
			});
		} else if (prop === "assign") {
			proxy = wrapFn(nativeFn, (target, that, args) => {
				if (that !== fakeLocation) {
					return Reflect_apply(target, that, args);
				}
				if (args.length === 0) {
					return Reflect_apply(target, self.location, args);
				}
				const rawUrl =
					typeof args[0] !== "symbol"
						? client.concealUrlFragment(String(args[0]))
						: args[0];
				const sender = incumbentFor(client, interceptDepth(client)) ?? client;
				const rewritten = sender.rewriteUrl(rawUrl, {
					navigateType: "location",
					isIframe:
						iswindow && typeof client.parentFrame() === "object"
							? "1"
							: undefined,
				});
				sender.navigateLocation(self.location, 1, rewritten);
				Tap.dispatch(
					client.hooks.lifecycle.navigate,
					{
						type: "location",
					},
					{
						url: client.url.href,
					},
				);
			});
		} else if (prop === "reload") {
			proxy = wrapFn(nativeFn, (target, that, args) => {
				if (that !== fakeLocation) {
					return Reflect_apply(target, that, args);
				}
				Reflect_apply(target, self.location, args);
			});
		} else if (prop === "replace") {
			proxy = wrapFn(nativeFn, (target, that, args) => {
				if (that !== fakeLocation) {
					return Reflect_apply(target, that, args);
				}
				if (args.length === 0) {
					return Reflect_apply(target, self.location, args);
				}
				const rawUrl =
					typeof args[0] !== "symbol"
						? client.concealUrlFragment(String(args[0]))
						: args[0];
				const sender = incumbentFor(client, interceptDepth(client)) ?? client;
				const rewritten = sender.rewriteUrl(rawUrl, {
					navigateType: "location",
					isIframe:
						iswindow && typeof client.parentFrame() === "object"
							? "1"
							: undefined,
				});
				sender.navigateLocation(self.location, 2, rewritten);
				Tap.dispatch(
					client.hooks.lifecycle.navigate,
					{
						type: "location",
					},
					{
						url: client.url.href,
					},
				);
			});
		} else {
			return;
		}

		Object_defineProperty(fakeLocation, prop, {
			value: proxy,
			writable: false,
			enumerable: native.enumerable ?? true,
			configurable: false,
		});
	};

	if (iswindow) {
		const ownKeys = Reflect_ownKeys(self.location);
		for (let i = 0; i < ownKeys.length; i++) {
			const prop = ownKeys[i];
			const native = Object_getOwnPropertyDescriptor(self.location, prop);
			if (!native) continue;

			if (typeof prop === "string" && URL_PROPS.has(prop)) {
				defineUrlProp(prop, native);
			} else if (prop === "ancestorOrigins" && native.get) {
				const origins = collectAncestorOrigins(client);
				const real = Reflect_apply(
					native.get,
					self.location,
					[],
				) as DOMStringList;
				const list = createAncestorOriginsProxy(client, real, origins);
				const get = wrapFn(native.get, (target, that, args) => {
					if (that !== fakeLocation) {
						return Reflect_apply(target, that, args);
					}
					return list;
				});
				Object_defineProperty(fakeLocation, "ancestorOrigins", {
					get,
					configurable: false,
					enumerable: native.enumerable ?? true,
				});
			} else if (prop === Symbol_toPrimitive) {
				Object_defineProperty(fakeLocation, prop, {
					value: native.value,
					writable: native.writable ?? false,
					enumerable: native.enumerable ?? false,
					configurable: native.configurable ?? false,
				});
			} else if (
				prop === "valueOf" ||
				prop === "toString" ||
				prop === "assign" ||
				prop === "reload" ||
				prop === "replace"
			) {
				defineMethod(prop, native);
			}
		}
	} else {
		// WorkerLocation defines URL accessors on WorkerLocation.prototype rather
		// than as own instance properties; intercept the prototype accessors so
		// `Object.getOwnPropertyNames(location)` stays `[]` and prototype getters work.
		const urlprops = [
			"protocol",
			"hash",
			"host",
			"hostname",
			"href",
			"origin",
			"pathname",
			"port",
			"search",
		];
		for (const prop of drain(urlprops)) {
			const native = Object_getOwnPropertyDescriptor(Location.prototype, prop);
			if (!native?.get || !native.configurable) continue;
			const get = wrapFn(native.get, (target, that, args) => {
				if (that === fakeLocation) {
					return client.url[prop as keyof URL];
				}
				return Reflect_apply(target, that, args);
			});
			Object_defineProperty(Location.prototype, prop, {
				get,
				set: native.set,
				enumerable: native.enumerable ?? true,
				configurable: true,
			});
		}
		const toStringDesc = Object_getOwnPropertyDescriptor(
			Location.prototype,
			"toString",
		);
		if (
			toStringDesc &&
			typeof toStringDesc.value === "function" &&
			toStringDesc.configurable
		) {
			const toStringProxy = wrapFn(toStringDesc.value, (target, that, args) => {
				if (that === fakeLocation) {
					return client.url.href;
				}
				return Reflect_apply(target, that, args);
			});
			Object_defineProperty(Location.prototype, "toString", {
				value: toStringProxy,
				writable: toStringDesc.writable ?? true,
				enumerable: toStringDesc.enumerable ?? true,
				configurable: true,
			});
		}
	}

	return fakeLocation;
}
