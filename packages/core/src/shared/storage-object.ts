import {
	Number,
	Object_create,
	Object_defineProperty,
	Object_getOwnPropertyDescriptor,
	Object_hasOwn,
	Reflect_apply,
	Reflect_defineProperty,
	Reflect_get,
	Reflect_getOwnPropertyDescriptor,
	Reflect_has,
	Reflect_ownKeys,
	Reflect_set,
	String,
	TypeError,
	_WeakMap,
	_WeakSet,
} from "@/shared/snapshot";
import type {
	ScramjetStorageArea,
	ScramjetStorageContext,
	ScramjetStorageType,
} from "@/shared/storage";

interface VirtualStorageEntry {
	backend: ScramjetStorageArea;
	ctx: () => ScramjetStorageContext;
}

const virtualStorages = new _WeakMap<object, VirtualStorageEntry>();
const patchedPrototypes = new _WeakSet<object>();

function lookupVirtualStorage(
	receiver: unknown,
): VirtualStorageEntry | undefined {
	if (
		receiver === null ||
		(typeof receiver !== "object" && typeof receiver !== "function")
	)
		return undefined;
	return virtualStorages.get(receiver as object);
}

function makeDescriptor(props: PropertyDescriptor): PropertyDescriptor {
	const desc = Object_create(null) as PropertyDescriptor;
	if (Object_hasOwn(props, "configurable"))
		desc.configurable = props.configurable;
	if (Object_hasOwn(props, "enumerable")) desc.enumerable = props.enumerable;
	if (Object_hasOwn(props, "writable")) desc.writable = props.writable;
	if (Object_hasOwn(props, "value")) desc.value = props.value;
	if (Object_hasOwn(props, "get")) desc.get = props.get;
	if (Object_hasOwn(props, "set")) desc.set = props.set;
	return desc;
}

/**
 * Patches `Storage.prototype` once per realm so direct prototype invocations like
 * `Reflect.apply(Storage.prototype.key, localStorage, [0])` or
 * `Object.getOwnPropertyDescriptor(Storage.prototype, "length").get.call(localStorage)`
 * work on virtual Storage objects instead of failing V8's native Storage brand check.
 * Returns true only if all six Storage.prototype members are patched.
 */
function patchStoragePrototype(global: typeof globalThis): boolean {
	const proto = global.Storage?.prototype;
	if (!proto) return false;
	if (patchedPrototypes.has(proto)) return true;

	let patchedCount = 0;

	try {
		const lengthDesc = Object_getOwnPropertyDescriptor(proto, "length");
		if (lengthDesc?.get) {
			const origLengthGet = lengthDesc.get;
			const get = {
				length(this: unknown) {
					const entry = lookupVirtualStorage(this);
					if (entry) return entry.backend.length(entry.ctx());
					return Reflect_apply(origLengthGet, this, []);
				},
			}.length;
			Object_defineProperty(
				get,
				"name",
				makeDescriptor({ value: "get length", configurable: true }),
			);
			Object_defineProperty(
				proto,
				"length",
				makeDescriptor({
					configurable: lengthDesc.configurable,
					enumerable: lengthDesc.enumerable,
					get,
					set: lengthDesc.set,
				}),
			);
			patchedCount++;
		}

		const wrapMethod = (
			name: "getItem" | "setItem" | "removeItem" | "clear" | "key",
			arity: number,
			virtualImpl: (entry: VirtualStorageEntry, args: IArguments) => unknown,
		) => {
			const desc = Object_getOwnPropertyDescriptor(proto, name);
			if (!desc || typeof desc.value !== "function") return;
			const origFn = desc.value as (...args: any[]) => unknown;
			const wrapped = {
				[name](this: unknown) {
					const entry = lookupVirtualStorage(this);
					if (entry) return virtualImpl(entry, arguments);
					return Reflect_apply(origFn, this, arguments);
				},
			}[name];
			Object_defineProperty(
				wrapped,
				"name",
				makeDescriptor({ value: name, configurable: true }),
			);
			Object_defineProperty(
				wrapped,
				"length",
				makeDescriptor({ value: arity, configurable: true }),
			);
			Object_defineProperty(
				proto,
				name,
				makeDescriptor({
					configurable: desc.configurable,
					enumerable: desc.enumerable,
					writable: desc.writable,
					value: wrapped,
				}),
			);
			patchedCount++;
		};

		wrapMethod("getItem", 1, (entry, args) => {
			if (args.length < 1)
				throw new TypeError(
					"Failed to execute 'getItem' on 'Storage': 1 argument required, but only 0 present.",
				);
			return entry.backend.getItem(entry.ctx(), String(args[0]));
		});
		wrapMethod("setItem", 2, (entry, args) => {
			if (args.length < 2)
				throw new TypeError(
					`Failed to execute 'setItem' on 'Storage': 2 arguments required, but only ${args.length} present.`,
				);
			entry.backend.setItem(entry.ctx(), String(args[0]), String(args[1]));
		});
		wrapMethod("removeItem", 1, (entry, args) => {
			if (args.length < 1)
				throw new TypeError(
					"Failed to execute 'removeItem' on 'Storage': 1 argument required, but only 0 present.",
				);
			entry.backend.removeItem(entry.ctx(), String(args[0]));
		});
		wrapMethod("clear", 0, (entry) => {
			entry.backend.clear(entry.ctx());
		});
		wrapMethod("key", 1, (entry, args) => {
			if (args.length < 1)
				throw new TypeError(
					"Failed to execute 'key' on 'Storage': 1 argument required, but only 0 present.",
				);
			return entry.backend.key(entry.ctx(), Number(args[0]) >>> 0);
		});
	} catch {
		return false;
	}

	if (patchedCount === 6) {
		patchedPrototypes.add(proto);
		return true;
	}
	return false;
}

/**
 * A Storage object backed only by a {@link ScramjetStorageArea}, for documents with no storage of
 * their own, such as an opaque sandboxed frame whose localStorage getter throws. It behaves like
 * the browser's: methods on Storage.prototype, items as own properties, writes through the area.
 */
export function createStorageObject(
	global: typeof globalThis,
	storageType: ScramjetStorageType,
	backend: ScramjetStorageArea,
	context: () => Omit<ScramjetStorageContext, "storageType">,
): Storage {
	const ctx = (): ScramjetStorageContext => ({ ...context(), storageType });
	const hasPatchedProto = patchStoragePrototype(global);
	const target = Object_create(global.Storage?.prototype ?? null) as Storage;
	const methods: Record<string, (...args: any[]) => unknown> = {
		getItem(key: string) {
			if (!arguments.length)
				throw new TypeError("Storage getItem requires a key");
			return backend.getItem(ctx(), String(key));
		},
		setItem(key: string, value: string) {
			if (arguments.length < 2)
				throw new TypeError("Storage setItem requires a key and value");
			backend.setItem(ctx(), String(key), String(value));
		},
		removeItem(key: string) {
			if (!arguments.length)
				throw new TypeError("Storage removeItem requires a key");
			backend.removeItem(ctx(), String(key));
		},
		clear() {
			backend.clear(ctx());
		},
		key(index: number) {
			if (!arguments.length)
				throw new TypeError("Storage key requires an index");
			return backend.key(ctx(), Number(index) >>> 0);
		},
	};
	const own = (prop: PropertyKey) =>
		typeof prop === "string" && !(prop in methods) && prop !== "length";
	const proxy = new Proxy(target, {
		get(object, prop, receiver) {
			if (hasPatchedProto) {
				if (typeof prop === "symbol" || Reflect_has(object, prop))
					return Reflect_get(object, prop, receiver);
				return backend.getItem(ctx(), prop) ?? undefined;
			}
			if (prop === "length") return backend.length(ctx());
			if (typeof prop === "string" && prop in methods) return methods[prop];
			if (typeof prop === "symbol" || Reflect_has(object, prop))
				return Reflect_get(object, prop);
			return backend.getItem(ctx(), prop) ?? undefined;
		},
		set(object, prop, value) {
			if (!own(prop)) return Reflect_set(object, prop, value);
			backend.setItem(ctx(), String(prop), String(value));
			return true;
		},
		deleteProperty(_object, prop) {
			if (own(prop)) backend.removeItem(ctx(), String(prop));
			return true;
		},
		has(object, prop) {
			if (own(prop) && backend.getItem(ctx(), String(prop)) !== null)
				return true;
			return Reflect_has(object, prop);
		},
		ownKeys(object) {
			return [...(backend.keys?.(ctx()) ?? []), ...Reflect_ownKeys(object)];
		},
		getOwnPropertyDescriptor(object, prop) {
			if (own(prop)) {
				const value = backend.getItem(ctx(), String(prop));
				if (value !== null)
					return {
						value,
						enumerable: true,
						configurable: true,
						writable: true,
					};
			}
			return Reflect_getOwnPropertyDescriptor(object, prop);
		},
		defineProperty(object, prop, attributes) {
			if (!own(prop)) return Reflect_defineProperty(object, prop, attributes);
			backend.setItem(ctx(), String(prop), String(attributes.value ?? ""));
			return true;
		},
	});
	const entry: VirtualStorageEntry = { backend, ctx };
	virtualStorages.set(target, entry);
	virtualStorages.set(proxy, entry);
	return proxy;
}
