/**
 * Cross-origin `WindowProxy` and `Location` wrappers.
 *
 * Every proxied document shares the proxy's real browser origin, so the
 * browser's own cross-origin boundary never runs between two proxied sites (or
 * between a parent and a sandboxed opaque iframe). When a viewer obtains a
 * reference to a window whose `originKey` differs from its own (through
 * `MessageEvent.source`, `window.parent`, `window.top`, `window.opener`,
 * `window.open`, or `iframe.contentWindow`), this module hands back a stable
 * per-(viewer, WindowProxy) Proxy implementing the HTML specification's
 * `CrossOriginProperties` allowlist and throwing `SecurityError` for
 * everything else.
 *
 * Each Proxy resolves the target window's current `ScramjetClient` dynamically
 * from `box.globals` on every operation so navigations never use a stale
 * client or leak navigated-away realms, and switches seamlessly between
 * same-origin forwarding and cross-origin enforcement across navigations.
 * Note: this emulation exists for web-platform fidelity, not as a JS security
 * sandbox between same-process proxied origins.
 *
 * https://html.spec.whatwg.org/multipage/nav-history-apis.html#cross-origin-objects
 */

import type { ScramjetClient } from "@client/index";
import type { AnyFunction } from "@/types";
import { getClient } from "@client/clients";
import { SCRAMJETCLIENT } from "@/symbols";
import {
	controllerNamespace,
	keyedBuild,
	runtimeNamespace,
	wasmNamespace,
} from "@/runtime-identity";
import { serializeOriginKey } from "@client/shared/postmessage";
import { isGeneratedFrameName } from "@client/helpers";
import { incumbentFor } from "@client/shared/incumbency";
import { incumbencyMode } from "@/shared/incumbency";
import {
	Array_includes,
	Number_parseInt,
	Object_create,
	Object_getOwnPropertyDescriptor,
	Object_getPrototypeOf,
	Object_keys,
	Object_setPrototypeOf,
	Reflect_apply,
	Reflect_defineProperty,
	Reflect_deleteProperty,
	Reflect_get,
	Reflect_has,
	Reflect_ownKeys,
	Reflect_set,
	String,
	String_startsWith,
	String_substring,
	String_toLowerCase,
	String_trim,
	Symbol_hasInstance,
	Symbol_isConcatSpreadable,
	Symbol_toStringTag,
	_URL,
	_WeakMap,
} from "@/shared/snapshot";

const CROSS_ORIGIN_WINDOW_KEYS = [
	"window",
	"self",
	"location",
	"closed",
	"frames",
	"length",
	"top",
	"opener",
	"parent",
	"postMessage",
	"blur",
	"focus",
	"close",
];

const CROSS_ORIGIN_LOCATION_KEYS = ["href", "replace"];

/**
 * Keys that HTML's CrossOriginGetOwnPropertyHelper answers with a harmless
 * `{ value: undefined, writable: false, enumerable: false, configurable: true }`
 * descriptor so Promises and built-in checks do not throw SecurityError.
 */
function isHarmlessCrossOriginKey(prop: string | symbol): boolean {
	return (
		prop === "then" ||
		prop === Symbol_toStringTag ||
		prop === Symbol_hasInstance ||
		prop === Symbol_isConcatSpreadable
	);
}

const HARMLESS_DESCRIPTOR: PropertyDescriptor = {
	value: undefined,
	writable: false,
	enumerable: false,
	configurable: true,
};

/** Whether `prop` is a canonical non-negative integer index below `length`. */
function isFrameIndex(prop: string | symbol, length: number): boolean {
	if (typeof prop !== "string" || prop.length === 0) return false;
	const n = Number_parseInt(prop, 10);
	if (!(n >= 0 && n < length)) return false;

	return String(n) === prop;
}

function securityError(
	viewer: ScramjetClient,
	iface: "Window" | "Location",
	action: string,
	prop?: string | symbol,
): DOMException {
	const viewerOrigin = serializeOriginKey(viewer.originKey);
	const propDesc =
		typeof prop === "string"
			? ` a named property '${prop}'`
			: typeof prop === "symbol"
				? " a property"
				: "";

	return viewer.errors.domException("SecurityError", {
		detail: `Failed to ${action}${propDesc} ${action === "set" ? "on" : "from"} '${iface}': Blocked a frame with origin "${viewerOrigin}" from accessing a cross-origin frame.`,
	});
}

/**
 * Unwrap the rewriter's `$scramjet__<name>` prefix on an unsafe-global
 * property name when it reaches a cross-origin proxy.
 */
function unrewriteWrappedProp(
	viewer: ScramjetClient,
	prop: string | symbol,
): { logical: string | symbol; wasWrapped: boolean } {
	if (typeof prop !== "string") return { logical: prop, wasWrapped: false };
	const base = viewer.config.globals.wrappropertybase;
	if (!String_startsWith(prop, base)) {
		return { logical: prop, wasWrapped: false };
	}
	const rest = String_substring(prop, base.length);
	if (
		rest === "location" ||
		rest === "parent" ||
		rest === "top" ||
		rest === "eval"
	) {
		return { logical: rest, wasWrapped: true };
	}

	return { logical: prop, wasWrapped: false };
}

/**
 * Creates a non-constructible method in `viewer`'s own realm so its
 * `.constructor` belongs to `viewer.global`, not the target window's realm.
 */
function isManagedWindow(viewer: ScramjetClient, candidate: Window): boolean {
	try {
		return !!(
			getClient(candidate) ??
			viewer.box.globals.get(candidate as unknown as Self)
		);
	} catch {
		return true;
	}
}

function isShimKeyFor(viewer: ScramjetClient, key: string | symbol): boolean {
	if (key === SCRAMJETCLIENT) return true;
	if (typeof key !== "string") return false;
	const globals = viewer.config.globals;
	if (!keyedBuild) return String_startsWith(key, "$scramjet");
	if (String_startsWith(key, globals.wrappropertybase)) return true;
	if (
		key === runtimeNamespace ||
		key === controllerNamespace ||
		key === wasmNamespace
	) {
		return true;
	}
	const names = Object_keys(globals);
	for (let i = 0; i < names.length; i++) {
		if (globals[names[i] as keyof typeof globals] === key) return true;
	}
	return false;
}

function makeViewerMethod(
	viewer: ScramjetClient,
	name: string,
	params: string,
	impl: (thisArg: any, args: ArrayLike<any>) => any,
	nativeTarget?: AnyFunction,
): AnyFunction {
	let fn: AnyFunction | undefined;
	const ViewerFunction = viewer.nativeStore.get("window")?.Function?.value;
	if (typeof ViewerFunction === "function") {
		try {
			fn = new ViewerFunction(
				"__impl",
				`return ({ ${name}(${params}) { return __impl(this, arguments); } }).${name};`,
			)(impl);
		} catch {
			// fall back to local realm function if Function construction is unavailable
		}
	}

	if (!fn) {
		fn = function (this: any, ...args: any[]) {
			return impl(this, args);
		};
	}
	if (nativeTarget) {
		viewer.box.unproxy.set(
			fn,
			viewer.box.unproxy.get(nativeTarget) ?? nativeTarget,
		);
	}
	return fn;
}

function makeViewerGetter(
	viewer: ScramjetClient,
	name: string,
	impl: (thisArg: any) => any,
	nativeTarget?: AnyFunction,
): () => any {
	let fn: (() => any) | undefined;
	const ViewerFunction = viewer.nativeStore.get("window")?.Function?.value;
	if (typeof ViewerFunction === "function") {
		try {
			fn = new ViewerFunction(
				"__impl",
				"__gopd",
				`return __gopd({ get ${name}() { return __impl(this); } }, "${name}").get;`,
			)(impl, Object_getOwnPropertyDescriptor);
		} catch {
			// fall back
		}
	}

	if (!fn) {
		fn = function (this: any) {
			return impl(this);
		};
	}
	if (nativeTarget) {
		viewer.box.unproxy.set(
			fn,
			viewer.box.unproxy.get(nativeTarget) ?? nativeTarget,
		);
	}
	return fn;
}

function makeViewerSetter(
	viewer: ScramjetClient,
	name: string,
	impl: (thisArg: any, value: any) => void,
	nativeTarget?: AnyFunction,
): (value: any) => void {
	let fn: ((value: any) => void) | undefined;
	const ViewerFunction = viewer.nativeStore.get("window")?.Function?.value;
	if (typeof ViewerFunction === "function") {
		try {
			fn = new ViewerFunction(
				"__impl",
				"__gopd",
				`return __gopd({ set ${name}(v) { __impl(this, v); } }, "${name}").set;`,
			)(impl, Object_getOwnPropertyDescriptor);
		} catch {
			// fall back
		}
	}

	if (!fn) {
		fn = function (this: any, value: any) {
			impl(this, value);
		};
	}
	if (nativeTarget) {
		viewer.box.unproxy.set(
			fn,
			viewer.box.unproxy.get(nativeTarget) ?? nativeTarget,
		);
	}
	return fn;
}

function getOrCreateCache(viewer: ScramjetClient): _WeakMap<Window, Window> {
	let cache = viewer.box.crossOriginWindowCaches.get(viewer);
	if (!cache) {
		cache = new _WeakMap<Window, Window>();
		viewer.box.crossOriginWindowCaches.set(viewer, cache);
	}

	return cache;
}

/**
 * Whether `url`, resolved against `viewer.meta.base`, targets an origin
 * different from `viewer.originKey` (used to decide whether a newly opened
 * popup or newly attached iframe should start out wrapped so identity stays
 * stable once the cross-origin navigation commits).
 */
export function isCrossOriginTargetUrl(
	viewer: ScramjetClient,
	url: string | null | undefined,
): boolean {
	if (!url) return false;
	const trimmed = String_trim(url);
	if (trimmed === "") return false;
	const lower = String_toLowerCase(trimmed);
	if (
		lower === "about:blank" ||
		String_startsWith(lower, "about:blank?") ||
		String_startsWith(lower, "about:blank#") ||
		lower === "about:srcdoc" ||
		String_startsWith(lower, "javascript:")
	) {
		return false;
	}
	try {
		const parsed = new _URL(trimmed, viewer.meta.base);
		if (parsed.origin === "null") return true;

		return parsed.origin !== viewer.originKey;
	} catch {
		return false;
	}
}

function isDescendantOf(
	ancestor: ScramjetClient,
	candidate: ScramjetClient | undefined,
): boolean {
	let cur: ScramjetClient | "top" | "unreachable" | "foreign" | undefined =
		candidate;
	for (let i = 0; i < 32 && cur && typeof cur === "object"; i++) {
		const p = cur.parentFrame();
		if (p === ancestor) return true;
		cur = p;
	}

	return false;
}

function hasTransientUserActivation(viewer: ScramjetClient): boolean {
	try {
		const nav = new viewer.native.window(viewer.global).navigator;

		return !!nav?.userActivation?.isActive;
	} catch {
		return false;
	}
}

function enforceSandboxNavigation(
	viewer: ScramjetClient,
	realTarget: Window,
	targetClient: ScramjetClient | undefined,
): void {
	if (!viewer.isSandboxed) return;
	if (realTarget === (viewer.global as unknown as Window)) return;
	if (isDescendantOf(viewer, targetClient)) return;

	const topWindow = viewer.topmostClient().global as unknown as Window;
	if (realTarget === topWindow) {
		if (viewer.allowTopNavigation) return;
		if (
			viewer.allowTopNavigationByUserActivation &&
			hasTransientUserActivation(viewer)
		) {
			return;
		}
		throw viewer.errors.domException("SecurityError", {
			detail:
				"The frame attempting navigation of the top-level window is sandboxed, but the flag of 'allow-top-navigation' or 'allow-top-navigation-by-user-activation' is not set.",
		});
	}

	throw viewer.errors.domException("SecurityError", {
		detail:
			"The frame attempting navigation is sandboxed and is not allowed to navigate this browsing context.",
	});
}

function navigateCrossOrigin(
	viewer: ScramjetClient,
	realTarget: Window,
	rawValue: unknown,
	isReplace: boolean,
): void {
	const targetClient = viewer.box.globals.get(realTarget as unknown as Self);
	enforceSandboxNavigation(viewer, realTarget, targetClient);

	const rawStr = String(rawValue);
	if (
		String_startsWith(String_toLowerCase(String_trim(rawStr)), "javascript:")
	) {
		throw securityError(viewer, "Location", "set", "href");
	}

	// HTML spec: resolve relative URLs against the caller's (entry settings) base URL.
	let resolved = rawStr;
	try {
		resolved = new _URL(rawStr, viewer.meta.base).href;
	} catch {
		// keep raw string so target navigation can handle or reject it
	}

	if (targetClient) {
		if (isReplace) {
			targetClient.locationProxy.replace(resolved);
		} else {
			targetClient.url = resolved;
		}
	} else if (isReplace) {
		realTarget.location.replace(resolved);
	} else {
		realTarget.location.href = resolved;
	}
}

function findNamedChildWindow(
	viewer: ScramjetClient,
	targetClient: ScramjetClient,
	realTarget: Window,
	prop: string | symbol,
): Window | null {
	if (typeof prop !== "string" || prop.length === 0) return null;
	let len = 0;
	try {
		len = new targetClient.native.window(realTarget).length;
	} catch {
		return null;
	}
	for (let i = 0; i < len; i++) {
		let child: Window | undefined;
		try {
			child = Reflect_get(realTarget, i) as Window | undefined;
		} catch {
			continue;
		}
		if (!child) continue;
		const childClient = viewer.box.globals.get(child as unknown as Self);
		try {
			const nWin = new (childClient ?? targetClient).native.window(child);
			const frameEl = nWin.frameElement as Element | null;
			if (frameEl) {
				const attrName = targetClient.attributes.get(frameEl, "name");
				if (attrName === prop) return child;
			}
			const rawName = nWin.name;
			if (rawName && !isGeneratedFrameName(rawName) && rawName === prop) {
				return child;
			}
		} catch {
			// skip unreachable child
		}
	}

	return null;
}

function createCrossOriginLocation(
	viewer: ScramjetClient,
	realTarget: Window,
): Location {
	const doReplace = (url: unknown) => {
		navigateCrossOrigin(viewer, realTarget, url, true);
	};
	const doSetHref = (value: unknown) => {
		navigateCrossOrigin(viewer, realTarget, value, false);
	};

	const nativeLocReplace = Object_getOwnPropertyDescriptor(
		viewer.global.location,
		"replace",
	)?.value;
	const nativeLocHrefSet = Object_getOwnPropertyDescriptor(
		viewer.global.location,
		"href",
	)?.set;

	const replaceFn = makeViewerMethod(
		viewer,
		"replace",
		"url",
		(_thisArg, args) => doReplace(args[0]),
		typeof nativeLocReplace === "function" ? nativeLocReplace : undefined,
	);

	const hrefSetter = makeViewerSetter(
		viewer,
		"href",
		(_thisArg, value) => {
			doSetHref(value);
		},
		typeof nativeLocHrefSet === "function" ? nativeLocHrefSet : undefined,
	);

	return new Proxy(Object_create(null), {
		get(_target, prop) {
			if (isHarmlessCrossOriginKey(prop)) return undefined;
			if (prop === "replace") return replaceFn;

			throw securityError(viewer, "Location", "read", prop);
		},
		set(_target, prop, value) {
			if (prop === "href") {
				doSetHref(value);

				return true;
			}

			throw securityError(viewer, "Location", "set", prop);
		},
		has(_target, prop) {
			if (isHarmlessCrossOriginKey(prop)) return true;
			if (Array_includes(CROSS_ORIGIN_LOCATION_KEYS, prop as string)) {
				return true;
			}

			throw securityError(viewer, "Location", "read", prop);
		},
		deleteProperty(_target, prop) {
			throw securityError(viewer, "Location", "delete", prop);
		},
		defineProperty(_target, prop) {
			throw securityError(viewer, "Location", "define", prop);
		},
		getOwnPropertyDescriptor(_target, prop) {
			if (isHarmlessCrossOriginKey(prop)) return HARMLESS_DESCRIPTOR;
			if (prop === "replace") {
				return {
					value: replaceFn,
					writable: false,
					enumerable: false,
					configurable: true,
				};
			}
			if (prop === "href") {
				return {
					get: undefined,
					set: hrefSetter,
					enumerable: false,
					configurable: true,
				};
			}

			throw securityError(viewer, "Location", "read", prop);
		},
		ownKeys() {
			return [
				"href",
				"replace",
				"then",
				Symbol_toStringTag,
				Symbol_hasInstance,
				Symbol_isConcatSpreadable,
			];
		},
		getPrototypeOf() {
			return null;
		},
		setPrototypeOf() {
			throw securityError(viewer, "Location", "set prototype");
		},
		isExtensible() {
			return true;
		},
		preventExtensions() {
			throw securityError(viewer, "Location", "prevent extensions");
		},
	}) as unknown as Location;
}

/**
 * Returns `targetWindow` directly when it is `viewer`'s own window, or when it
 * is same-origin with `viewer` and no proxy has been handed out for it yet
 * (unless `forceProxy` is true, e.g. for a popup or iframe targeting a
 * cross-origin URL). Once a proxy is created for `(viewer, realTarget)`, the
 * same proxy is always returned so `===` identity holds across navigations,
 * while its traps dynamically look up the current client in `box.globals`.
 */
export function wrapWindowFor(
	viewer: ScramjetClient,
	targetWindow: Window | null | undefined,
	forceProxy = false,
): Window | null {
	if (!targetWindow) return null;

	// If already a cross-origin proxy or facade, unwrap to the real window
	const unwrappedTarget = viewer.unwrapFacade(targetWindow);
	const realTarget =
		viewer.box.crossOriginWindows.get(unwrappedTarget) ?? unwrappedTarget;

	if (realTarget === (viewer.global as unknown as Window)) {
		return realTarget;
	}

	const cache = getOrCreateCache(viewer);
	const existing = cache.get(realTarget);
	if (existing) return existing;

	const initialClient = viewer.box.globals.get(realTarget as unknown as Self);
	if (!forceProxy) {
		if (!initialClient) {
			// Outside Scramjet's sandbox (or genuinely cross-origin in the browser)
			return realTarget;
		}
		if (initialClient.originKey === viewer.originKey) {
			return realTarget;
		}
	}

	const boundMethods = new _WeakMap<AnyFunction, AnyFunction>();

	const getTargetClient = (): ScramjetClient | undefined =>
		viewer.box.globals.get(realTarget as unknown as Self);

	const isCrossOriginNow = (): boolean => {
		const tc = getTargetClient();

		return !!tc && tc.originKey !== viewer.originKey;
	};

	let cachedLocation: Location | null = null;
	const getCrossOriginLocation = (): Location => {
		if (!cachedLocation) {
			cachedLocation = createCrossOriginLocation(viewer, realTarget);
		}

		return cachedLocation;
	};

	const viewerWinStore = viewer.nativeStore.get("window");
	const blurFn = makeViewerMethod(
		viewer,
		"blur",
		"",
		(thisArg) => {
			const unwrapped = viewer.unwrapFacade(thisArg);
			const real = viewer.box.crossOriginWindows.get(unwrapped) ?? unwrapped;
			const tc = viewer.box.globals.get(real as unknown as Self) ?? viewer;
			new tc.native.window(real).blur();
		},
		viewerWinStore?.blur?.value,
	);

	const closeFn = makeViewerMethod(
		viewer,
		"close",
		"",
		(thisArg) => {
			const unwrapped = viewer.unwrapFacade(thisArg);
			const real = viewer.box.crossOriginWindows.get(unwrapped) ?? unwrapped;
			const tc = viewer.box.globals.get(real as unknown as Self) ?? viewer;
			new tc.native.window(real).close();
		},
		viewerWinStore?.close?.value,
	);

	const focusFn = makeViewerMethod(
		viewer,
		"focus",
		"",
		(thisArg) => {
			const unwrapped = viewer.unwrapFacade(thisArg);
			const real = viewer.box.crossOriginWindows.get(unwrapped) ?? unwrapped;
			const tc = viewer.box.globals.get(real as unknown as Self) ?? viewer;
			new tc.native.window(real).focus();
		},
		viewerWinStore?.focus?.value,
	);

	// Per-viewer realm postMessage wrapper so `xwin.postMessage.constructor`
	// belongs to `viewer`, while forwarding pst/bound incumbency cleanly.
	const postMessageFn = makeViewerMethod(
		viewer,
		"postMessage",
		"message",
		(thisArg, args) => {
			const unwrapped = viewer.unwrapFacade(thisArg);
			const real = viewer.box.crossOriginWindows.get(unwrapped) ?? unwrapped;
			if (viewer.realm) {
				return viewer.realm.postWindowMessage(
					real as Window,
					viewer.realm.wrapWindowMessage(args),
				);
			}
			const tc =
				viewer.box.globals.get(real as unknown as Self) ?? getTargetClient();
			const targetPostMessage =
				tc?.postMessageFn ??
				viewer.postMessageFn ??
				Reflect_get(realTarget, "postMessage");

			const mode = incumbencyMode(viewer.context);
			if (mode === "pst") {
				// Frame 0: rawCallSites, 1: incumbentFor, 2: impl, 3: viewer postMessage, 4: caller
				const callerIncumbent = incumbentFor(viewer, 2);
				if (callerIncumbent) {
					const stack = viewer.box.backupincumbents;
					const depth = stack.length;
					stack[depth] = callerIncumbent;
					try {
						return Reflect_apply(targetPostMessage, real, args);
					} finally {
						stack.length = depth;
					}
				}
			}

			return Reflect_apply(targetPostMessage, real, args);
		},
		viewerWinStore?.postMessage?.value,
	);
	viewer.box.incumbentSinks.add(postMessageFn);

	const readLength = (): number => {
		const tc = getTargetClient();
		if (!tc) {
			try {
				return realTarget.length;
			} catch {
				return 0;
			}
		}
		try {
			return new tc.native.window(realTarget).length;
		} catch {
			return 0;
		}
	};

	const readCrossOriginProp = (
		logical: string | symbol,
		targetClient: ScramjetClient,
	): any => {
		const nWin = new targetClient.native.window(realTarget);

		switch (logical) {
			case "window":
			case "self":
			case "frames":
				return proxy;
			case "closed":
				return nWin.closed;
			case "length":
				return nWin.length;
			case "location":
				return getCrossOriginLocation();
			case "parent": {
				const p = targetClient.parentFrame();
				return wrapWindowFor(
					viewer,
					typeof p === "object" ? (p.global as unknown as Window) : realTarget,
				);
			}
			case "top":
				return wrapWindowFor(
					viewer,
					targetClient.topmostClient().global as unknown as Window,
				);
			case "opener": {
				const op = nWin.opener as Window | null;

				return op && isManagedWindow(viewer, op)
					? wrapWindowFor(viewer, op)
					: null;
			}
			case "postMessage":
				return postMessageFn;
			case "blur":
				return blurFn;
			case "close":
				return closeFn;
			case "focus":
				return focusFn;
		}

		if (isFrameIndex(logical, nWin.length)) {
			const child = Reflect_get(realTarget, logical) as Window | undefined;

			return child ? wrapWindowFor(viewer, child) : undefined;
		}

		const named = findNamedChildWindow(
			viewer,
			targetClient,
			realTarget,
			logical,
		);
		if (named) return wrapWindowFor(viewer, named);

		throw securityError(viewer, "Window", "read", logical);
	};

	const locationSetter = makeViewerSetter(
		viewer,
		"location",
		(_thisArg, value) => {
			navigateCrossOrigin(viewer, realTarget, value, false);
		},
		viewerWinStore?.location?.set,
	);

	// Viewer-realm getters for HTML CrossOriginProperties accessor descriptors.
	const accessorGetters: Record<string, () => any> = Object_create(null);
	const accessorProps = [
		"window",
		"self",
		"location",
		"closed",
		"frames",
		"length",
		"top",
		"opener",
		"parent",
	];
	for (let i = 0; i < accessorProps.length; i++) {
		const name = accessorProps[i];
		accessorGetters[name] = makeViewerGetter(
			viewer,
			name,
			() => Reflect_get(proxy, name),
			viewerWinStore?.[name]?.get,
		);
	}

	const wrapSameOriginMethod = (fn: AnyFunction): AnyFunction => {
		const cached = boundMethods.get(fn);
		if (cached) return cached;
		const wrapped = new Proxy(fn, {
			apply(target, thisArg, args) {
				return Reflect_apply(
					target,
					thisArg === proxy ? realTarget : thisArg,
					args,
				);
			},
		});
		viewer.box.unproxy.set(wrapped, viewer.box.unproxy.get(fn) ?? fn);
		boundMethods.set(fn, wrapped);

		return wrapped;
	};

	const proxy: Window = new Proxy(Object_create(null), {
		get(_target, rawProp) {
			if (!isCrossOriginNow()) {
				const tc = getTargetClient();
				const { logical, wasWrapped } = unrewriteWrappedProp(viewer, rawProp);
				if (tc) {
					if (logical === "location") return tc.locationProxy;
					if (logical === "eval") return tc.indirectEval;
					if (logical === "parent") {
						const p = tc.parentFrame();
						return wrapWindowFor(
							viewer,
							typeof p === "object"
								? (p.global as unknown as Window)
								: realTarget,
						);
					}
					if (logical === "top") {
						return wrapWindowFor(
							viewer,
							tc.topmostClient().global as unknown as Window,
						);
					}
					if (rawProp === "opener") {
						const op = new tc.native.window(realTarget).opener as Window | null;

						return op && isManagedWindow(viewer, op)
							? wrapWindowFor(viewer, op)
							: null;
					}
					if (isFrameIndex(rawProp, readLength())) {
						const child = Reflect_get(realTarget, rawProp) as
							| Window
							| undefined;

						return child ? wrapWindowFor(viewer, child) : undefined;
					}
				}
				const prop = wasWrapped ? logical : rawProp;
				const val = Reflect_get(realTarget, prop, realTarget);
				if (
					(prop === "window" || prop === "self" || prop === "frames") &&
					val === realTarget
				) {
					return proxy;
				}
				if (typeof val === "function") {
					return wrapSameOriginMethod(val);
				}

				return val;
			}

			if (isHarmlessCrossOriginKey(rawProp)) return undefined;

			const targetClient = getTargetClient()!;
			const { logical } = unrewriteWrappedProp(viewer, rawProp);

			return readCrossOriginProp(logical, targetClient);
		},
		set(_target, rawProp, value) {
			if (!isCrossOriginNow()) {
				const tc = getTargetClient();
				const { logical, wasWrapped } = unrewriteWrappedProp(viewer, rawProp);
				if (tc && logical === "location") {
					tc.url = value;

					return true;
				}

				return Reflect_set(
					realTarget,
					wasWrapped ? logical : rawProp,
					value,
					realTarget,
				);
			}

			const { logical } = unrewriteWrappedProp(viewer, rawProp);
			if (logical === "location") {
				navigateCrossOrigin(viewer, realTarget, value, false);

				return true;
			}

			throw securityError(viewer, "Window", "set", logical);
		},
		has(_target, prop) {
			if (!isCrossOriginNow()) {
				return Reflect_has(realTarget, prop);
			}

			if (isHarmlessCrossOriginKey(prop)) return true;
			if (Array_includes(CROSS_ORIGIN_WINDOW_KEYS, prop as string)) {
				return true;
			}
			if (isFrameIndex(prop, readLength())) return true;
			const tc = getTargetClient();
			if (tc && findNamedChildWindow(viewer, tc, realTarget, prop)) {
				return true;
			}

			throw securityError(viewer, "Window", "read", prop);
		},
		deleteProperty(_target, prop) {
			if (!isCrossOriginNow()) {
				return Reflect_deleteProperty(realTarget, prop);
			}

			throw securityError(viewer, "Window", "delete", prop);
		},
		defineProperty(_target, prop, descriptor) {
			if (!isCrossOriginNow()) {
				return Reflect_defineProperty(realTarget, prop, descriptor);
			}

			throw securityError(viewer, "Window", "define", prop);
		},
		getOwnPropertyDescriptor(_target, prop) {
			if (!isCrossOriginNow()) {
				if (isShimKeyFor(viewer, prop)) return undefined;
				const desc = Object_getOwnPropertyDescriptor(realTarget, prop);
				if (!desc) return undefined;
				// Dummy target has no own non-configurable properties, so report
				// configurable: true to satisfy Proxy [[GetOwnProperty]] invariants.
				if (!desc.configurable) {
					return { ...desc, configurable: true };
				}

				return desc;
			}

			if (isHarmlessCrossOriginKey(prop)) return HARMLESS_DESCRIPTOR;

			if (typeof prop === "string" && prop in accessorGetters) {
				return {
					get: accessorGetters[prop],
					set: prop === "location" ? locationSetter : undefined,
					enumerable: false,
					configurable: true,
				};
			}

			if (
				prop === "postMessage" ||
				prop === "blur" ||
				prop === "focus" ||
				prop === "close"
			) {
				return {
					value: Reflect_get(proxy, prop),
					writable: false,
					enumerable: false,
					configurable: true,
				};
			}

			if (isFrameIndex(prop, readLength())) {
				return {
					value: Reflect_get(proxy, prop),
					writable: false,
					enumerable: false,
					configurable: true,
				};
			}

			const tc = getTargetClient();
			if (tc) {
				const named = findNamedChildWindow(viewer, tc, realTarget, prop);
				if (named) {
					return {
						value: wrapWindowFor(viewer, named),
						writable: false,
						enumerable: false,
						configurable: true,
					};
				}
			}

			throw securityError(viewer, "Window", "read", prop);
		},
		ownKeys() {
			if (!isCrossOriginNow()) {
				const raw = Reflect_ownKeys(realTarget);
				const out: (string | symbol)[] = [];
				for (let i = 0; i < raw.length; i++) {
					if (!isShimKeyFor(viewer, raw[i])) out[out.length] = raw[i];
				}
				return out;
			}

			const len = readLength();
			const keys: (string | symbol)[] = [];
			for (let i = 0; i < len; i++) {
				keys[keys.length] = String(i);
			}
			for (let i = 0; i < CROSS_ORIGIN_WINDOW_KEYS.length; i++) {
				keys[keys.length] = CROSS_ORIGIN_WINDOW_KEYS[i];
			}
			keys[keys.length] = "then";
			keys[keys.length] = Symbol_toStringTag;
			keys[keys.length] = Symbol_hasInstance;
			keys[keys.length] = Symbol_isConcatSpreadable;

			return keys;
		},
		getPrototypeOf() {
			if (!isCrossOriginNow()) {
				return Object_getPrototypeOf(realTarget);
			}

			return null;
		},
		setPrototypeOf(_target, proto) {
			if (!isCrossOriginNow()) {
				Object_setPrototypeOf(realTarget, proto);

				return true;
			}

			throw securityError(viewer, "Window", "set prototype");
		},
		isExtensible() {
			return true;
		},
		preventExtensions() {
			if (!isCrossOriginNow()) {
				return false;
			}

			throw securityError(viewer, "Window", "prevent extensions");
		},
	}) as unknown as Window;

	cache.set(realTarget, proxy);
	viewer.box.crossOriginWindows.set(proxy, realTarget);

	return proxy;
}
