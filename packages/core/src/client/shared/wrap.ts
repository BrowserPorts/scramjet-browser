import { iswindow } from "@client/entry";
import { SCRAMJETCLIENT } from "@/symbols";
import { getClient, ScramjetClient } from "@client/index";
import { wrapWindowFor } from "@client/crossorigin";
// import { argdbg } from "@client/shared/err";
import {
	Object_defineProperty,
	Object_getOwnPropertyDescriptor,
	Object_getPrototypeOf,
	Reflect_apply,
	Reflect_ownKeys,
	String,
	drain,
	Array_includes,
	Object_keys,
	String_startsWith,
	_WeakSet,
} from "@/shared/snapshot";
import {
	controllerNamespace,
	keyedBuild,
	runtimeNamespace,
	wasmNamespace,
} from "@/runtime-identity";

export function createWrapFn(client: ScramjetClient, self: GlobalThis) {
	let wrappedParent: Window | null = null;
	let wrappedTop: Window | null = null;
	if (iswindow) {
		const win = self as Self;
		const isManagedWindow = (candidate: Window): boolean => {
			try {
				return !!(
					getClient(candidate) ?? client.box.globals.get(candidate as Self)
				);
			} catch {
				return false;
			}
		};
		try {
			if (isManagedWindow(self.parent)) {
				// ... then we're in a subframe, and the parent frame is also in a proxy context, so we should return its proxy
				wrappedParent = self.parent;
			} else {
				// ... then we should pretend we aren't nested and return the current window
				wrappedParent = win;
			}
		} catch {
			// accessing self.parent can throw if it's cross-origin, in which case we should also pretend we aren't nested
			wrappedParent = win;
		}
		// instead of returning top, we need to return the uppermost parent that's inside a scramjet context
		let current: Window = win;
		for (;;) {
			const test = current.parent.self;
			if (test === current) break; // there is no parent, actual or emulated.

			try {
				// ... then `test` represents a window outside of the proxy context, and therefore `current` is the topmost window in the proxy context
				if (!isManagedWindow(test)) break;
			} catch {
				// accessing test can throw if it's cross-origin, in which case we should also break
				break;
			}
			// test is also insde a proxy, so we should continue up the chain
			current = test;
		}
		wrappedTop = current;
	}

	const exposeManagedWindow = (w: Window | null): Window | null => {
		if (!w || client.box.crossOriginWindows.has(w)) return w;
		return client.exposeFacade(w);
	};

	return function (identifier: any) {
		if (identifier === self.location) return client.locationProxy;
		if (identifier !== null && typeof identifier === "object") {
			const locClient = client.box.locations.get(identifier);
			if (locClient) return locClient.locationProxy;
		}
		if (identifier === self.eval) {
			return client.indirectEval;
		}
		if (iswindow) {
			if (identifier === self.parent) {
				return exposeManagedWindow(wrapWindowFor(client, wrappedParent));
			} else if (identifier === self.top) {
				return exposeManagedWindow(wrapWindowFor(client, wrappedTop));
			}
		}
		if (
			client.facadeBridge &&
			identifier !== null &&
			(typeof identifier === "object" || typeof identifier === "function")
		) {
			const raw = client.facadeBridge.unwrap(identifier);
			if (raw !== identifier) {
				if (raw === self.location) return client.locationProxy;
				if (raw === self.eval) return client.indirectEval;
				if (iswindow) {
					if (raw === self.parent) {
						return exposeManagedWindow(wrapWindowFor(client, wrappedParent));
					} else if (raw === self.top) {
						return exposeManagedWindow(wrapWindowFor(client, wrappedTop));
					}
				}
			}
		}
		return identifier;
	};
}

export const order = 4;
// Rewritten code is what calls these helpers, and in realm mode nothing is rewritten
export const enabled = (client: ScramjetClient) =>
	!client.flagEnabled("realmExecution");
export default function (client: ScramjetClient, self: GlobalThis) {
	// the native `location` accessor, so a read or write through another
	// window-like object whose own accessor throws (a cross-origin window) can
	// be told apart from one that throws for any other reason
	const realLocationDescriptor = iswindow
		? Object_getOwnPropertyDescriptor(self, "location")
		: undefined;
	const sameLocationAccessor = (
		that: any,
		half: "get" | "set",
		error: unknown,
	): boolean => {
		const native = realLocationDescriptor?.[half];
		if (!native) return false;
		let own: PropertyDescriptor | undefined;
		try {
			own = Object_getOwnPropertyDescriptor(that, "location");
		} catch {
			throw error;
		}

		return own?.[half] === native;
	};

	// a temporary slot that $call can use to store the receiver
	Object_defineProperty(self, client.config.globals.tempreceiverid, {
		value: undefined,
		writable: true,
		configurable: false,
		enumerable: false,
	});

	// the same, for the callee of an optional call, which has to be parked
	// before the arguments are evaluated so that a nullish one can skip them
	Object_defineProperty(self, client.config.globals.tempcalleeid, {
		value: undefined,
		writable: true,
		configurable: false,
		enumerable: false,
	});

	// temporary slot for destructuring/for-of assignments to `location`
	Object_defineProperty(self, client.config.globals.templocid, {
		value: undefined,
		writable: true,
		configurable: false,
		enumerable: false,
	});

	let adoptNullPrototypeFn: ((target: unknown) => void) | null = null;
	const wrapHelperFn = function (identifier: any, adopt?: number) {
		if (adopt === 1) {
			if (
				typeof identifier === "object" &&
				identifier !== null &&
				Object_getPrototypeOf(identifier) === null
			) {
				adoptNullPrototypeFn?.(identifier);
			}

			return identifier;
		}

		return client.wrapfn(identifier);
	};
	client.box.shimValues.add(wrapHelperFn);
	Object_defineProperty(self, client.config.globals.wrapfn, {
		value: wrapHelperFn,
		writable: false,
		configurable: false,
		enumerable: false,
	});
	const wrapPropertyFn = function (str: any) {
		if (
			str === "location" ||
			str === "parent" ||
			str === "top" ||
			str === "eval"
		)
			return client.config.globals.wrappropertybase + str;

		return str;
	};
	client.box.shimValues.add(wrapPropertyFn);
	Object_defineProperty(self, client.config.globals.wrappropertyfn, {
		value: wrapPropertyFn,
		writable: false,
		configurable: false,
		enumerable: false,
	});
	const cleanRestFn = function (obj: any) {
		if (
			(typeof obj !== "object" && typeof obj !== "function") ||
			obj === null
		) {
			return;
		}
		const unsafe = ["location", "parent", "top", "eval"];
		for (let i = 0; i < unsafe.length; i++) {
			const name = unsafe[i];
			const desc = Object_getOwnPropertyDescriptor(obj, name);
			if (!desc || !("value" in desc)) continue;
			const val = desc.value;
			let replacement = client.wrapfn(val);
			if (
				replacement === val &&
				typeof val === "object" &&
				val !== null &&
				client.box.globals.has(val as Self)
			) {
				replacement = wrapWindowFor(client, val);
			}
			if (replacement !== val && desc.writable) {
				obj[name] = replacement;
			} else if (replacement !== val && desc.configurable) {
				Object_defineProperty(obj, name, { ...desc, value: replacement });
			}
		}
	};
	client.box.shimValues.add(cleanRestFn);
	Object_defineProperty(self, client.config.globals.cleanrestfn, {
		value: cleanRestFn,
		writable: false,
		configurable: false,
		enumerable: false,
	});

	const locationPropGet = function (this: any) {
		if (this === self || this === self.document) {
			return client.locationProxy;
		}
		const raw = client.unwrapFacade(this);
		if (raw !== this && (raw === self || raw === self.document)) {
			return client.locationProxy;
		}

		try {
			const val = this.location;
			if (val !== null && typeof val === "object") {
				const locClient =
					client.box.locations.get(val) ??
					client.box.locations.get(client.unwrapFacade(val));
				if (locClient) return locClient.locationProxy;
			}
			return val;
		} catch (error) {
			if (sameLocationAccessor(raw, "get", error)) return client.locationProxy;
			throw error;
		}
	};
	const locationPropSet = function (this: any, value: any) {
		if (this === self || this === self.document) {
			client.url = value;

			return;
		}
		const raw = client.unwrapFacade(this);
		if (raw !== this && (raw === self || raw === self.document)) {
			client.url = value;

			return;
		}
		try {
			this.location = value;
		} catch (error) {
			if (sameLocationAccessor(raw, "set", error)) {
				client.url = value;

				return;
			}
			throw error;
		}
	};
	const parentPropGet = function (this: any) {
		return client.wrapfn(this.parent);
	};
	const parentPropSet = function (this: any, value: any) {
		this.parent = value;
	};
	const topPropGet = function (this: any) {
		return client.wrapfn(this.top);
	};
	const topPropSet = function (this: any, value: any) {
		this.top = value;
	};
	const evalPropGet = function (this: any) {
		return client.wrapfn(this.eval);
	};
	const evalPropSet = function (this: any, value: any) {
		this.eval = value;
	};
	client.box.shimValues.add(locationPropGet);
	client.box.shimValues.add(locationPropSet);
	client.box.shimValues.add(parentPropGet);
	client.box.shimValues.add(parentPropSet);
	client.box.shimValues.add(topPropGet);
	client.box.shimValues.add(topPropSet);
	client.box.shimValues.add(evalPropGet);
	client.box.shimValues.add(evalPropSet);

	Object_defineProperty(
		self.Object.prototype,
		client.config.globals.wrappropertybase + "location",
		{
			get: locationPropGet,
			set: locationPropSet,
			configurable: false,
			enumerable: false,
		},
	);
	Object_defineProperty(
		self.Object.prototype,
		client.config.globals.wrappropertybase + "parent",
		{
			get: parentPropGet,
			set: parentPropSet,
			configurable: false,
			enumerable: false,
		},
	);
	Object_defineProperty(
		self.Object.prototype,
		client.config.globals.wrappropertybase + "top",
		{
			get: topPropGet,
			set: topPropSet,
			configurable: false,
			enumerable: false,
		},
	);
	Object_defineProperty(
		self.Object.prototype,
		client.config.globals.wrappropertybase + "eval",
		{
			get: evalPropGet,
			set: evalPropSet,
			configurable: false,
			enumerable: false,
		},
	);

	// location = "..." can't be rewritten as wrapfn(location) = ..., so instead it is rewritten as
	// ((t)=>$scramjet$tryset(location,"=",t)?t:(location=t))(...)
	// it has to be a discrete function because there's always the possibility that "location" is a local variable
	const trysetFn = function (lhs: any, op: string, rhs: any) {
		const targetClient =
			client.box.locations.get(lhs) ??
			client.box.locations.get(client.unwrapFacade(lhs));
		if (targetClient) {
			targetClient.url = op === "+=" ? targetClient.url.href + rhs : rhs;
			return true;
		}

		return false;
	};
	client.box.shimValues.add(trysetFn);
	Object_defineProperty(self, client.config.globals.trysetfn, {
		value: trysetFn,
		writable: false,
		configurable: false,
		enumerable: false,
	});

	// Hide the shim's own globals from key enumeration.
	//
	// They are defined non-enumerable, so `Object.keys` and `for-in` already
	// miss them -- but `getOwnPropertyNames` and `Reflect.ownKeys` report
	// non-enumerable properties too, and walking the global is the first thing
	// a fingerprinter does. A page reading
	// `Object.getOwnPropertyNames(window)` got `$scramjet`,
	// `$scramjetController`, `$scramjet$rewrite` and the rest back by name,
	// and `Object.prototype` handed over `$scramjet__location` and its
	// siblings -- none of which exist on any browser.
	//
	// `$scramjet` prefixes every one of them, and a page that has its own is
	// already broken under a proxy that claims the name. The one symbol on the
	// global, the client's own, goes the same way
	//
	// A keyed build's names share no prefix, so there they are matched by name:
	// the helpers' globals, the bundles', and everything under the property
	// wrapper's base
	const globals = client.config.globals;
	const keyedNames: string[] = [];
	if (keyedBuild) {
		for (const key of drain(Object_keys(globals))) {
			keyedNames[keyedNames.length] = globals[key as keyof typeof globals];
		}
		keyedNames[keyedNames.length] = runtimeNamespace;
		keyedNames[keyedNames.length] = controllerNamespace;
		keyedNames[keyedNames.length] = wasmNamespace;
	}
	const isShimKey = (k: unknown) =>
		k === SCRAMJETCLIENT ||
		(typeof k === "string" &&
			(keyedBuild
				? Array_includes(keyedNames, k) ||
					String_startsWith(k, globals.wrappropertybase)
				: String_startsWith(k, "$scramjet")));
	// they are only ever defined on managed globals, on managed Object.prototypes,
	// and on adopted null-prototype objects. Checking the shared SingletonBox maps
	// covers cross-realm reflection (`iframe.contentWindow.Object.getOwnPropertyNames(window)`).
	const objectPrototype = self.Object.prototype;
	const nullPrototyped = client.box.nullPrototyped;
	const carriesShimKeysRaw = (target: unknown) =>
		target === self ||
		target === objectPrototype ||
		((typeof target === "object" || typeof target === "function") &&
			target !== null &&
			(client.box.globals.has(target as Self) ||
				client.box.objectPrototypes.has(target) ||
				nullPrototyped.has(target)));
	const carriesShimKeys = (target: unknown) => {
		if (carriesShimKeysRaw(target)) return true;
		const raw = client.unwrapFacade(target);
		return raw !== target && carriesShimKeysRaw(raw);
	};

	const isOwnShimDescriptor = (
		target: unknown,
		key: string | symbol,
	): boolean => {
		if (!isShimKey(key)) return false;
		if (carriesShimKeys(target)) return true;
		const unwrapped = client.unwrapFacade(target);
		const candidate = unwrapped !== target ? unwrapped : target;
		if (
			(typeof candidate !== "object" && typeof candidate !== "function") ||
			candidate === null
		) {
			return false;
		}
		try {
			const desc = Object_getOwnPropertyDescriptor(candidate, key);
			if (!desc) return false;
			if (key === SCRAMJETCLIENT) {
				return client.box.clients.includes(desc.value);
			}
			return (
				(typeof desc.get === "function" &&
					client.box.shimValues.has(desc.get)) ||
				(typeof desc.set === "function" &&
					client.box.shimValues.has(desc.set)) ||
				(typeof desc.value === "function" &&
					client.box.shimValues.has(desc.value))
			);
		} catch {
			return false;
		}
	};

	// The rewriter turns `o.parent` into `o.<base>parent`, which finds the
	// accessor above on Object.prototype and so reads and writes `o.parent`.
	// An object with no prototype never finds it: a write made a data property
	// called `<base>parent`, which `Object.keys` and `JSON.stringify` then
	// showed the page under that name, and a `parent` put there any other way,
	// by `Object.assign` or a descriptor, read back as undefined. A dictionary
	// with a key called `top` is ordinary, and it went out mangled.
	//
	// Such an object is given the same accessors as its own. They are not
	// enumerable, and the listings below leave them out, so the page sees the
	// object as it made it.
	//
	// Object literals with `__proto__: null` (or a runtime expression that
	// evaluates to `null`) are wrapped by the rewriter as `$scramjet$wrap(o, 1)`,
	// which calls `adoptNullPrototype` here when the resulting prototype is null.
	const wrappedNames = ["location", "parent", "top", "eval"];
	const adoptNullPrototype = (target: unknown) => {
		if (
			(typeof target !== "object" && typeof target !== "function") ||
			target === null ||
			nullPrototyped.has(target)
		)
			return;
		try {
			for (let i = 0; i < wrappedNames.length; i++) {
				const key = globals.wrappropertybase + wrappedNames[i];
				const accessor = Object_getOwnPropertyDescriptor(objectPrototype, key);
				if (!accessor) continue;
				Object_defineProperty(target, key, {
					get: accessor.get,
					set: accessor.set,
					configurable: true,
					enumerable: false,
				});
			}
			nullPrototyped.add(target);
		} catch {
			// not extensible, or a proxy that refuses: left as it was
		}
	};
	adoptNullPrototypeFn = adoptNullPrototype;
	client.Proxy("Object.create", {
		apply(ctx) {
			if (ctx.args[0] !== null) return;
			const made = ctx.call();
			adoptNullPrototype(made);

			return ctx.return(made);
		},
	});
	client.Proxy(["Object.setPrototypeOf", "Reflect.setPrototypeOf"], {
		apply(ctx) {
			if (ctx.args[1] !== null) return;
			const target = ctx.args[0];
			const result = ctx.call();
			// Reflect's says whether it took; Object's throws when it did not
			if (result !== false) adoptNullPrototype(target);

			return ctx.return(result);
		},
	});
	client.Trap("Object.prototype.__proto__", {
		set(ctx, value) {
			ctx.set(value);
			if (value === null) adoptNullPrototype(ctx.this);
		},
	});
	client.Proxy("RegExp.prototype.exec", {
		apply(ctx) {
			const result = ctx.call();
			if (result !== null && typeof result === "object") {
				const groupsDesc = Object_getOwnPropertyDescriptor(result, "groups");
				const groups = groupsDesc?.value;
				if (
					typeof groups === "object" &&
					groups !== null &&
					Object_getPrototypeOf(groups) === null
				) {
					adoptNullPrototype(groups);
				}
				const indicesDesc = Object_getOwnPropertyDescriptor(result, "indices");
				const indices = indicesDesc?.value;
				if (typeof indices === "object" && indices !== null) {
					const idxGroupsDesc = Object_getOwnPropertyDescriptor(
						indices,
						"groups",
					);
					const idxGroups = idxGroupsDesc?.value;
					if (
						typeof idxGroups === "object" &&
						idxGroups !== null &&
						Object_getPrototypeOf(idxGroups) === null
					) {
						adoptNullPrototype(idxGroups);
					}
				}
			}

			return ctx.return(result);
		},
	});
	if (typeof (self.Object as any).groupBy === "function") {
		client.Proxy("Object.groupBy", {
			apply(ctx) {
				const result = ctx.call();
				if (
					typeof result === "object" &&
					result !== null &&
					Object_getPrototypeOf(result) === null
				) {
					adoptNullPrototype(result);
				}

				return ctx.return(result);
			},
		});
	}
	const filtered = {
		apply(ctx) {
			const target = ctx.args[0];
			const knownCarrier = carriesShimKeys(target);
			// the browser's own array, compacted in place: it stays of the
			// page's realm, and nothing of the page's runs to make another
			const keys = ctx.call() as (string | symbol)[];
			let kept = 0;
			for (let i = 0; i < keys.length; i++) {
				const k = keys[i];
				const hide = knownCarrier
					? isShimKey(k)
					: isOwnShimDescriptor(target, k);
				if (!hide) keys[kept++] = k;
			}
			keys.length = kept;

			return ctx.return(keys);
		},
	};

	client.Proxy("Object.getOwnPropertyNames", filtered);
	client.Proxy("Object.getOwnPropertySymbols", filtered);
	client.Proxy("Reflect.ownKeys", filtered);

	client.Proxy("Object.getOwnPropertyDescriptors", {
		apply(ctx) {
			const target = ctx.args[0];
			const knownCarrier = carriesShimKeys(target);
			const descs = ctx.call() as Record<string | symbol, unknown>;
			for (const k of drain(Reflect_ownKeys(descs))) {
				const hide = knownCarrier
					? isShimKey(k)
					: isOwnShimDescriptor(target, k);
				if (hide) delete descs[k];
			}

			return ctx.return(descs);
		},
	});

	// Fast-path wrappers for the hottest property-inspection builtins: bypass
	// `client.Proxy` slot/ctx allocation when the receiver does not carry shim
	// keys, and run ECMAScript ToPropertyKey once so key objects with custom
	// `toString`/`Symbol.toPrimitive` cannot sneak a shim key past `isShimKey`.
	const toPropertyKey = (raw: unknown): string | symbol => {
		if (typeof raw === "string" || typeof raw === "symbol") return raw;
		if (typeof raw !== "object" || raw === null) return String(raw);

		return Reflect_ownKeys({ [raw as any]: 0 })[0];
	};

	const installFastShimGuard = (
		owner: object,
		prop: string,
		apply: (
			target: (...args: any[]) => any,
			thisArg: unknown,
			args: unknown[],
		) => unknown,
	) => {
		const desc = Object_getOwnPropertyDescriptor(owner, prop);
		if (!desc || typeof desc.value !== "function" || !desc.configurable) return;
		const nativeFn = desc.value;
		const wrapped = new Proxy(nativeFn, { apply });
		client.box.unproxy.set(wrapped, nativeFn);
		Object_defineProperty(owner, prop, {
			value: wrapped,
			writable: desc.writable,
			enumerable: desc.enumerable,
			configurable: desc.configurable,
		});
	};

	const descriptorGuard = (
		target: (...args: any[]) => any,
		thisArg: unknown,
		args: unknown[],
	) => {
		const obj = args[0];
		if (carriesShimKeys(obj)) {
			const raw = args[1];
			const key = toPropertyKey(raw);
			if (isShimKey(key)) return undefined;
			if (key !== raw) return Reflect_apply(target, thisArg, [obj, key]);
		}

		return Reflect_apply(target, thisArg, args);
	};

	installFastShimGuard(
		self.Object,
		"getOwnPropertyDescriptor",
		descriptorGuard,
	);
	installFastShimGuard(
		self.Reflect,
		"getOwnPropertyDescriptor",
		descriptorGuard,
	);
	installFastShimGuard(self.Object, "hasOwn", (target, thisArg, args) => {
		const obj = args[0];
		if (carriesShimKeys(obj)) {
			const raw = args[1];
			const key = toPropertyKey(raw);
			if (isShimKey(key)) return false;
			if (key !== raw) return Reflect_apply(target, thisArg, [obj, key]);
		}

		return Reflect_apply(target, thisArg, args);
	});
	installFastShimGuard(
		objectPrototype,
		"hasOwnProperty",
		(target, thisArg, args) => {
			if (carriesShimKeys(thisArg)) {
				const raw = args[0];
				const key = toPropertyKey(raw);
				if (isShimKey(key)) return false;
				if (key !== raw) return Reflect_apply(target, thisArg, [key]);
			}

			return Reflect_apply(target, thisArg, args);
		},
	);

	const lookupAccessorGuard = (
		target: (...args: any[]) => any,
		thisArg: unknown,
		args: unknown[],
	) => {
		if (thisArg !== null && thisArg !== undefined) {
			const raw = args[0];
			if (typeof raw === "string") {
				if (isShimKey(raw)) return undefined;
			} else {
				const key = toPropertyKey(raw);
				if (isShimKey(key)) return undefined;
				if (key !== raw) return Reflect_apply(target, thisArg, [key]);
			}
		}

		return Reflect_apply(target, thisArg, args);
	};
	installFastShimGuard(
		objectPrototype,
		"__lookupGetter__",
		lookupAccessorGuard,
	);
	installFastShimGuard(
		objectPrototype,
		"__lookupSetter__",
		lookupAccessorGuard,
	);

	// the bundles' own globals, `$scramjet` and `$scramjetController`, are
	// ordinary assignments, so enumerable: `Object.keys(window)` and for-in
	// would list them
	for (const k of drain(Reflect_ownKeys(self))) {
		if (typeof k !== "string" || !isShimKey(k)) continue;
		const descriptor = Object_getOwnPropertyDescriptor(self, k);
		if (descriptor?.enumerable && descriptor.configurable) {
			Object_defineProperty(self, k, { enumerable: false });
		}
	}
}
