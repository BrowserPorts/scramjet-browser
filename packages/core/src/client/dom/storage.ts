import { ScramjetClient, type Trap } from "@client/index";
import { Arguments, Constructor, Returns, Type } from "@client/webidl";
import {
	Object_create,
	Object_getPrototypeOf,
	Object_hasOwn,
	Object_keys,
	Reflect_apply,
	Reflect_get,
	Reflect_getOwnPropertyDescriptor,
	Reflect_ownKeys,
	String_startsWith,
	String_substring,
	_Set,
	_WeakMap,
	drain,
} from "@/shared/snapshot";

export const enabled = (_client: ScramjetClient, self: Self) =>
	"Storage" in self && "localStorage" in self;

export default function (client: ScramjetClient, self: Self) {
	// `scopeOrigin` rather than `url.origin`: an about:blank frame's storage
	// area is its creator's, and its own URL has no origin to key on - so every
	// one of them on every site would otherwise share the single "" namespace,
	// which is a cross-site read and write of both areas. The whole origin and
	// not the host, so that `http://x` and `https://x` get one area each the
	// way a browser gives them one, and so that this keys the same way
	// `caches.ts`, `indexeddb.ts` and `opfs.ts` do.
	//
	// The separator is always included, never the bare origin.
	// `startsWith(origin)` would also match another site's keys whenever one
	// origin is a prefix of another - "https://a.com" against
	// "https://a.com.evil@secret" - and each of those was then chopped at
	// `origin.length + 1` and handed over as this site's own. "@" makes the
	// boundary unambiguous, because an origin cannot contain one.
	const prefix = () => `${client.scopeOrigin}@`;

	/**
	 * The real storage area behind a receiver.
	 *
	 * The page never holds one directly - it holds the wrapper below - and the
	 * native members brand-check, so a wrapper has to be mapped back before it
	 * is handed to one. Anything else is passed through untouched so that the
	 * native raises its own "Illegal invocation".
	 */
	const areaOf = (that: any): any => client.box.unproxy.get(that) ?? that;

	/**
	 * This site's keys, as they are stored - namespace included.
	 *
	 * An indexed loop rather than `Array.prototype.filter`, which is
	 * page-writable: replacing it hands `length`, `key()` and `clear()` a list
	 * of some other site's keys, and `clear()` acts on whatever it is given.
	 */
	const scopedKeys = (area: Storage) => {
		const scope = prefix();
		const all = Object_keys(area);
		const mine: string[] = [];

		for (const key of drain(all)) {
			if (String_startsWith(key, scope)) mine[mine.length] = key;
		}

		return mine;
	};

	// https://html.spec.whatwg.org/multipage/webstorage.html#the-storage-interface
	//
	// The members live on `Storage.prototype` because that is where a browser
	// keeps them, so they are ordinary intercepted members - not arrows minted
	// per read by the wrapper's `get` trap, which would differ from a native
	// one in identity, `name` and `Function.prototype.toString`.
	//
	// Every member below reaches the native through `new client.native.Storage(
	// areaOf(this))`. `areaOf` maps the wrapper the page holds back to the real
	// area and passes anything else through untouched, so a receiver that is
	// not a Storage still reaches the native and still gets its "Illegal
	// invocation". The lint rule only recognises a literal `this`, so it cannot
	// see a receiver that went through a helper - hence a disable per member.
	client.Intercept(
		class extends Storage {
			@Type("unsigned long")
			// eslint-disable-next-line scramjet-core/intercept-brand-check -- reaches the native through `areaOf(this)`
			get length(): number {
				const area = areaOf(this);
				// reached on every path, so a receiver that is not a Storage gets
				// the native's own "Illegal invocation" rather than a count
				void new client.native.Storage(area).length;

				return scopedKeys(area).length;
			}

			@Arguments("unsigned long")
			@Returns("DOMString?")
			// eslint-disable-next-line scramjet-core/intercept-brand-check -- reaches the native through `areaOf(this)`
			key(index: number): string | null {
				const area = areaOf(this);
				// before the range test rather than inside it: a receiver that is
				// not a Storage owes the native's "Illegal invocation" whatever the
				// index is. Gated on the out-of-range branch,
				// `key.call({ "https://a.example@x": 1 }, 0)` answered "x"
				void new client.native.Storage(area).length;

				// the *name*, not the value, and with the namespace taken off -
				// this is what a page iterating `localStorage.key(i)` and feeding
				// the result back to `getItem` needs. Out of range is null
				const keys = scopedKeys(area);
				if (index < 0 || index >= keys.length) return null;

				return String_substring(keys[index], prefix().length);
			}

			@Arguments("DOMString")
			@Returns("DOMString?")
			// eslint-disable-next-line scramjet-core/intercept-brand-check -- reaches the native through `areaOf(this)`
			getItem(key: string): string | null {
				return new client.native.Storage(areaOf(this)).getItem(prefix() + key);
			}

			@Arguments("DOMString", "DOMString")
			@Returns("undefined")
			// eslint-disable-next-line scramjet-core/intercept-brand-check -- reaches the native through `areaOf(this)`
			setItem(key: string, value: string): void {
				new client.native.Storage(areaOf(this)).setItem(prefix() + key, value);
			}

			@Arguments("DOMString")
			@Returns("undefined")
			// eslint-disable-next-line scramjet-core/intercept-brand-check -- reaches the native through `areaOf(this)`
			removeItem(key: string): void {
				new client.native.Storage(areaOf(this)).removeItem(prefix() + key);
			}

			@Arguments()
			@Returns("undefined")
			// eslint-disable-next-line scramjet-core/intercept-brand-check -- reaches the native through `areaOf(this)`
			clear(): void {
				const area = areaOf(this);
				const nArea = new client.native.Storage(area);

				// this site's entries only, never the whole area. `Object_keys`
				// snapshots, so removing while iterating is safe
				for (const key of drain(scopedKeys(area))) {
					nArea.removeItem(key);
				}
			}
		},
	);

	/**
	 * Whether `prop` is a member of the interface rather than a stored item.
	 *
	 * `Storage` has no `[LegacyOverrideBuiltIns]`, so a named property never
	 * shadows a built-in: `localStorage.getItem` is the method even when an
	 * item of that name exists. Taken from the prototype chain once, so the
	 * list cannot drift.
	 */
	const memberNames = new _Set<string>();
	for (
		let proto = self.Storage.prototype as any;
		proto;
		proto = Object_getPrototypeOf(proto)
	) {
		const keys = Reflect_ownKeys(proto);
		for (const key of drain(keys)) {
			if (typeof key === "string") memberNames.add(key as string);
		}
	}

	const isMember = (prop: string | symbol): boolean =>
		typeof prop === "symbol" || memberNames.has(prop);

	const item = (area: Storage, prop: string): string | null =>
		new client.native.Storage(area).getItem(prefix() + prop);

	const makeHandler = (): ProxyHandler<Storage> => {
		// Per-wrapper own-property overrides for member/symbol keys so writing
		// e.g. `localStorage.getItem = 123` stays isolated to this site instead of
		// mutating the shared native Storage instance across origins.
		const overrides: Record<PropertyKey, PropertyDescriptor> =
			Object_create(null);

		return {
			get(target, prop, receiver) {
				if (isMember(prop)) {
					if (Object_hasOwn(overrides, prop)) {
						const desc = overrides[prop];
						if (desc.get) return Reflect_apply(desc.get, receiver, []);
						return desc.value;
					}
					return Reflect_get(target, prop);
				}

				const value = item(target, prop as string);
				return value === null ? undefined : value;
			},

			set(target, prop, value, receiver) {
				if (isMember(prop)) {
					if (Object_hasOwn(overrides, prop)) {
						const desc = overrides[prop];
						if (desc.set) {
							Reflect_apply(desc.set, receiver, [value]);
							return true;
						}
						if (desc.get || desc.writable === false) return false;
						desc.value = value;
						return true;
					}
					overrides[prop] = {
						value,
						writable: true,
						enumerable: true,
						configurable: true,
					};
					return true;
				}

				new client.native.Storage(target).setItem(
					prefix() + (prop as string),
					value,
				);

				return true;
			},

			has(target, prop) {
				if (isMember(prop)) {
					return Object_hasOwn(overrides, prop) || prop in target;
				}

				return item(target, prop as string) !== null;
			},

			deleteProperty(target, prop) {
				if (isMember(prop)) {
					delete overrides[prop];
					return true;
				}

				new client.native.Storage(target).removeItem(
					prefix() + (prop as string),
				);

				return true;
			},

			ownKeys(target) {
				const scope = prefix();
				const keys: (string | symbol)[] = [];
				const seen = new _Set<string | symbol>();
				const own = Reflect_ownKeys(target);

				for (const key of drain(own)) {
					if (typeof key !== "string" || !String_startsWith(key, scope))
						continue;
					const logical = String_substring(key, scope.length);
					seen.add(logical);
					keys[keys.length] = logical;
				}
				for (const key of drain(Reflect_ownKeys(overrides))) {
					if (!seen.has(key)) keys[keys.length] = key;
				}

				return keys;
			},

			getOwnPropertyDescriptor(target, property) {
				if (isMember(property)) {
					if (Object_hasOwn(overrides, property)) {
						return overrides[property];
					}
					return Reflect_getOwnPropertyDescriptor(target, property);
				}

				const value = item(target, property as string);
				if (value === null) return undefined;

				return {
					value,
					enumerable: true,
					configurable: true,
					writable: true,
				};
			},

			defineProperty(target, property, attributes) {
				if (isMember(property)) {
					// Proxy invariant: target does not hold this own property, so
					// non-configurable definitions must be rejected or stored configurable.
					if (attributes.configurable === false) return false;
					const prev = Object_hasOwn(overrides, property)
						? overrides[property]
						: undefined;
					if ("get" in attributes || "set" in attributes) {
						overrides[property] = {
							get: "get" in attributes ? attributes.get : prev?.get,
							set: "set" in attributes ? attributes.set : prev?.set,
							enumerable: attributes.enumerable ?? prev?.enumerable ?? false,
							configurable: true,
						};
					} else {
						overrides[property] = {
							value: "value" in attributes ? attributes.value : prev?.value,
							writable: attributes.writable ?? prev?.writable ?? false,
							enumerable: attributes.enumerable ?? prev?.enumerable ?? false,
							configurable: true,
						};
					}
					return true;
				}

				if (!("value" in attributes)) return false;

				new client.native.Storage(target).setItem(
					prefix() + (property as string),
					attributes.value,
				);

				return true;
			},
		};
	};

	/**
	 * One wrapper per area, minted on the first read and kept.
	 *
	 * `localStorage === localStorage` has to hold, and the wrapper also has to
	 * be findable from a receiver - see {@link areaOf} - which is what the
	 * `unproxy` entry is for.
	 */
	const wrappers = new _WeakMap<Storage, Storage>();
	const wrap = (area: Storage): Storage => {
		const existing = wrappers.get(area);
		if (existing) return existing;

		const proxy = new Proxy(area, makeHandler());
		wrappers.set(area, proxy);
		client.box.unproxy.set(proxy, area);

		return proxy;
	};
	client.box.storageWrappers.set(client, wrap);

	// Through `Trap`, not `delete self.localStorage` followed by an assignment:
	// the attribute stays a readonly accessor rather than becoming a data
	// property, and keeps its place in the window's own key order. `ctx.get()`
	// also keeps the native's brand check and its SecurityError for a document
	// that may not use storage.
	const trap: Trap<"localStorage" | "sessionStorage"> = {
		get(ctx) {
			return wrap(ctx.get() as Storage);
		},
	};
	client.Trap("localStorage", trap);
	client.Trap("sessionStorage", trap);

	// `e.storageArea` and `window.localStorage`/`sessionStorage` are Proxy
	// wrappers, which fail the native StorageEvent constructor's WebIDL Storage
	// brand check unless unwrapped back to the real Storage area.
	if ("StorageEvent" in self) {
		client.Intercept(
			class extends StorageEvent {
				@Constructor("DOMString", "optional any")
				static konstructor(type: string, eventInitDict?: StorageEventInit) {
					if (
						eventInitDict !== undefined &&
						eventInitDict !== null &&
						(typeof eventInitDict === "object" ||
							typeof eventInitDict === "function")
					) {
						const rawArea = Reflect_get(
							eventInitDict,
							"storageArea",
							eventInitDict,
						);
						const unwrapped =
							rawArea && typeof rawArea === "object"
								? areaOf(rawArea)
								: rawArea;
						if (unwrapped !== rawArea) {
							// Proxy view preserves inherited getters when constructing from
							// an existing StorageEvent (e.g. `new StorageEvent("storage", e)`).
							const view = new Proxy(Object_create(null), {
								get: (_, key) =>
									key === "storageArea"
										? unwrapped
										: Reflect_get(eventInitDict, key, eventInitDict),
							}) as StorageEventInit;
							return new this(type, view);
						}
					}
					return arguments.length < 2
						? new this(type)
						: new this(type, eventInitDict);
				}

				@Type("Storage?")
				// eslint-disable-next-line scramjet-core/intercept-brand-check -- brand-checked via native StorageEvent getter after stand-in unwrap
				get storageArea(): Storage | null {
					const target = (client.box.standIns.get(this) ??
						this) as StorageEvent;
					const area = new client.native.StorageEvent(target).storageArea;
					return area ? wrap(area) : area;
				}

				@Arguments(
					"DOMString",
					"optional boolean",
					"optional boolean",
					"optional DOMString?",
					"optional DOMString?",
					"optional DOMString?",
					"optional USVString?",
					"optional any",
				)
				@Returns("undefined")
				initStorageEvent(
					type: string,
					bubbles?: boolean,
					cancelable?: boolean,
					key?: string | null,
					oldValue?: string | null,
					newValue?: string | null,
					url?: string | null,
					storageArea?: Storage | null,
				): void {
					const unwrapped =
						storageArea && typeof storageArea === "object"
							? areaOf(storageArea)
							: storageArea;
					super.initStorageEvent(
						type,
						bubbles,
						cancelable,
						key,
						oldValue,
						newValue,
						url,
						unwrapped,
					);
				}
			},
		);
	}
}
