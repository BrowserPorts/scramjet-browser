import { iswindow } from "@client/entry";
import { SCRAMJETCLIENT } from "@/symbols";
import { ScramjetClient } from "@client/index";
// import { argdbg } from "@client/shared/err";
import {
	Object_defineProperty,
	Object_getOwnPropertyDescriptor,
	Reflect_ownKeys,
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
		try {
			if (SCRAMJETCLIENT in self.parent) {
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
				if (!(SCRAMJETCLIENT in test)) break;
			} catch {
				// accessing test can throw if it's cross-origin, in which case we should also break
				break;
			}
			// test is also insde a proxy, so we should continue up the chain
			current = test;
		}
		wrappedTop = current;
	}

	return function (identifier: any) {
		if (identifier === self.location) return client.locationProxy;
		if (identifier === self.eval) {
			return client.indirectEval;
		}
		if (iswindow) {
			if (identifier === self.parent) {
				return wrappedParent;
			} else if (identifier === self.top) {
				return wrappedTop;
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

	Object_defineProperty(self, client.config.globals.wrapfn, {
		value: client.wrapfn,
		writable: false,
		configurable: false,
		enumerable: false,
	});
	Object_defineProperty(self, client.config.globals.wrappropertyfn, {
		value: function (str) {
			if (
				str === "location" ||
				str === "parent" ||
				str === "top" ||
				str === "eval"
			)
				return client.config.globals.wrappropertybase + str;

			return str;
		},
		writable: false,
		configurable: false,
		enumerable: false,
	});
	Object_defineProperty(self, client.config.globals.cleanrestfn, {
		value: function (_obj) {
			// TODO
		},
		writable: false,
		configurable: false,
		enumerable: false,
	});

	Object_defineProperty(
		self.Object.prototype,
		client.config.globals.wrappropertybase + "location",
		{
			get: function () {
				// if (this.location.constructor.toString().includes("Location")) {

				if (this === self || this === self.document) {
					return client.locationProxy;
				}

				try {
					return this.location;
				} catch (error) {
					if (sameLocationAccessor(this, "get", error))
						return client.locationProxy;
					throw error;
				}
			},
			set(value: any) {
				if (this === self || this === self.document) {
					client.url = value;

					return;
				}
				try {
					this.location = value;
				} catch (error) {
					if (sameLocationAccessor(this, "set", error)) {
						client.url = value;

						return;
					}
					throw error;
				}
			},
			configurable: false,
			enumerable: false,
		},
	);
	Object_defineProperty(
		self.Object.prototype,
		client.config.globals.wrappropertybase + "parent",
		{
			get: function () {
				return client.wrapfn(this.parent);
			},
			set(value: any) {
				// i guess??
				this.parent = value;
			},
			configurable: false,
			enumerable: false,
		},
	);
	Object_defineProperty(
		self.Object.prototype,
		client.config.globals.wrappropertybase + "top",
		{
			get: function () {
				return client.wrapfn(this.top);
			},
			set(value: any) {
				this.top = value;
			},
			configurable: false,
			enumerable: false,
		},
	);
	Object_defineProperty(
		self.Object.prototype,
		client.config.globals.wrappropertybase + "eval",
		{
			get: function () {
				return client.wrapfn(this.eval);
			},
			set(value: any) {
				this.eval = value;
			},
			configurable: false,
			enumerable: false,
		},
	);

	// location = "..." can't be rewritten as wrapfn(location) = ..., so instead it will actually be rewritten as
	// ((t)=>$scramjet$tryset(location,"+=",t)||location+=t)(...);
	// it has to be a discrete function because there's always the possibility that "location" is a local variable
	// we have to use an IIFE to avoid duplicating side-effects in the getter
	Object_defineProperty(self, client.config.globals.trysetfn, {
		value: function (lhs: any, op: string, rhs: any) {
			if (client.box.locations.has(lhs)) {
				lhs.href = rhs;
				return true;
			}

			return false;
		},
		writable: false,
		configurable: false,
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
	// they are only ever defined on the global, on Object.prototype and on
	// the null-prototype objects below, and every other object's keys are the
	// page's own, whatever they are called
	const objectPrototype = self.Object.prototype;
	const nullPrototyped = new _WeakSet<object>();
	const carriesShimKeys = (target: unknown) =>
		target === self ||
		target === objectPrototype ||
		(typeof target === "object" &&
			target !== null &&
			nullPrototyped.has(target));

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
	// An object literal with `__proto__: null` is not reached from here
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
	const filtered = {
		apply(ctx) {
			if (!carriesShimKeys(ctx.args[0])) return;
			// the browser's own array, compacted in place: it stays of the
			// page's realm, and nothing of the page's runs to make another
			const keys = ctx.call() as (string | symbol)[];
			let kept = 0;
			for (let i = 0; i < keys.length; i++) {
				if (!isShimKey(keys[i])) keys[kept++] = keys[i];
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
			if (!carriesShimKeys(ctx.args[0])) return;
			const descs = ctx.call() as Record<string | symbol, unknown>;
			for (const k of drain(Reflect_ownKeys(descs))) {
				if (isShimKey(k)) delete descs[k];
			}

			return ctx.return(descs);
		},
	});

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
