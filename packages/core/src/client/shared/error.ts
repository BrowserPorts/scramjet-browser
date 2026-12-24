import { unrewriteUrl } from "@rewriters/url";
import { ScramjetClient } from "@client/index";
import { isOwnScript } from "@client/nativeerror";
import {
	pstAvailable,
	setRawFramesFormatterInstalled,
} from "@/shared/incumbency";
import { RAWFRAMES } from "@/symbols";
import {
	Array_join,
	Error as SnapshotError,
	Error_prototype_toString,
	Object_create,
	Object_defineProperty,
	Object_getOwnPropertyDescriptor,
	Object_getPrototypeOf,
	Reflect_apply,
	String,
	String_indexOf,
	String_slice,
	String_split,
	TypeError as SnapshotTypeError,
	_WeakMap,
} from "@/shared/snapshot";

export const enabled = (client: ScramjetClient) =>
	client.flagEnabled("cleanErrors") && !client.flagEnabled("realmExecution");

function scrubPrefixUrls(text: string, client: ScramjetClient): string {
	const prefixHref = client.context.prefix.href;
	if (String_indexOf(text, prefixHref) === -1) return text;
	let out = "";
	let cursor = 0;
	for (;;) {
		const at = String_indexOf(text, prefixHref, cursor);
		if (at === -1) {
			out += String_slice(text, cursor);
			break;
		}
		out += String_slice(text, cursor, at);
		let end = at + prefixHref.length;
		while (end < text.length) {
			const ch = text[end];
			if (
				ch === " " ||
				ch === "\t" ||
				ch === "\n" ||
				ch === "\r" ||
				ch === ")" ||
				ch === "," ||
				ch === '"' ||
				ch === "'"
			) {
				break;
			}
			end++;
		}
		// Strip trailing `:line:col` so unrewriteUrl sees the clean resource URL.
		let urlEnd = end;
		const colon2 = text.lastIndexOf(":", urlEnd - 1);
		if (colon2 > at + prefixHref.length) {
			const colon1 = text.lastIndexOf(":", colon2 - 1);
			if (colon1 > at + prefixHref.length) {
				const linePart = String_slice(text, colon1 + 1, colon2);
				const colPart = String_slice(text, colon2 + 1, urlEnd);
				if (/^\d+$/.test(linePart) && /^\d+$/.test(colPart)) {
					urlEnd = colon1;
				}
			}
		}
		const rawUrl = String_slice(text, at, urlEnd);
		const suffix = String_slice(text, urlEnd, end);
		try {
			out += unrewriteUrl(rawUrl, client.context) + suffix;
		} catch {
			out += rawUrl + suffix;
		}
		cursor = end;
	}
	return out;
}

const PASSTHROUGH_CALLSITE_METHODS = [
	"getThis",
	"getTypeName",
	"getFunction",
	"getFunctionName",
	"getMethodName",
	"getLineNumber",
	"getColumnNumber",
	"isToplevel",
	"isEval",
	"isNative",
	"isConstructor",
	"isAsync",
	"isPromiseAll",
	"getPromiseIndex",
	"getScriptHash",
	"getEnclosingColumnNumber",
	"getEnclosingLineNumber",
	"getPosition",
] as const;

function nativeProxy<T extends (...args: any[]) => any>(
	fn: T,
	name: string,
	length: number,
): T {
	Object_defineProperty(fn, "name", { value: name, configurable: true });
	Object_defineProperty(fn, "length", { value: length, configurable: true });
	// In V8, `Function.prototype.toString` on any callable Proxy returns
	// `"function () { [native code] }"`, closing the source-code leak without
	// needing a toString registry.
	return new Proxy(fn, {
		apply(target, thisArg, args) {
			return Reflect_apply(target, thisArg, args);
		},
	});
}

export default function (client: ScramjetClient, self: Self) {
	if (!pstAvailable) {
		// Non-V8 engines (Firefox/Safari): never install Error.prepareStackTrace,
		// which does not exist natively there; scrub Error.prototype.stack instead.
		const stackDesc = Object_getOwnPropertyDescriptor(
			client.global.Error.prototype,
			"stack",
		);
		if (stackDesc?.get && stackDesc.configurable) {
			const nativeGet = stackDesc.get;
			const wrappedGet = new Proxy(nativeGet, {
				apply(target, thisArg, args) {
					const raw = Reflect_apply(target, thisArg, args);
					if (typeof raw !== "string") return raw;
					const lines = String_split(raw, "\n");
					const kept: string[] = [];
					const FRAME_URL = /((?:https?|blob|data|file):[^\s)]+?):\d+:\d+/;
					for (let i = 0; i < lines.length; i++) {
						const line = lines[i];
						const m = FRAME_URL.exec(line);
						if (
							m &&
							isOwnScript(
								m[1],
								client.config.maskedfiles,
								client.context.prefix,
							)
						) {
							continue;
						}
						kept[kept.length] = scrubPrefixUrls(line, client);
					}
					return Array_join(kept, "\n");
				},
			});
			client.box.unproxy.set(wrappedGet, nativeGet);
			Object_defineProperty(client.global.Error.prototype, "stack", {
				get: wrappedGet,
				set: stackDesc.set,
				enumerable: stackDesc.enumerable,
				configurable: true,
			});
		}
		return;
	}

	// v8 only. Clean scramjet frames and URLs from stack traces while
	// preserving user-assigned `Error.prepareStackTrace` formatters.
	const rawSiteByWrapper = new _WeakMap<object, any>();
	const callSiteProto = Object_create(self.Object.prototype);

	const unrewriteMaybe = (value: unknown): unknown => {
		if (typeof value !== "string" || !value) return value;
		try {
			return unrewriteUrl(value, client.context);
		} catch {
			return value;
		}
	};

	const formatRawCallSite = (site: any): string => {
		let shown: string | null = null;
		try {
			shown = site.getScriptNameOrSourceURL();
		} catch {
			// frame has no script name
		}
		let frame = String(site);
		if (shown) {
			try {
				// splitting on the url rather than replaceAll, which a page can
				// replace on String.prototype
				frame = Array_join(
					String_split(frame, shown),
					unrewriteUrl(shown, client.context),
				);
			} catch {
				// not one of ours; leave the frame alone
			}
		}
		return scrubPrefixUrls(frame, client);
	};

	const requireRawSite = (receiver: unknown): any => {
		const raw =
			receiver !== null && typeof receiver === "object"
				? rawSiteByWrapper.get(receiver)
				: undefined;
		if (!raw) {
			throw new SnapshotTypeError("Illegal invocation");
		}
		return raw;
	};

	const callSiteMethods: Array<[string, (...args: any[]) => unknown]> = [];
	let unproxiedCallSiteProto = false;

	const defineCallSiteMethod = (
		name: string,
		impl: (this: any) => unknown,
	): void => {
		const proxy = nativeProxy(impl, name, 0);
		callSiteMethods[callSiteMethods.length] = [name, proxy];
		Object_defineProperty(callSiteProto, name, {
			value: proxy,
			writable: true,
			enumerable: false,
			configurable: true,
		});
	};

	defineCallSiteMethod("getFileName", function () {
		return unrewriteMaybe(requireRawSite(this).getFileName());
	});
	defineCallSiteMethod("getScriptNameOrSourceURL", function () {
		return unrewriteMaybe(requireRawSite(this).getScriptNameOrSourceURL());
	});
	defineCallSiteMethod("getEvalOrigin", function () {
		const raw = requireRawSite(this);
		const origin = raw.getEvalOrigin();
		if (typeof origin !== "string" || !origin) return origin;
		let shown: string | null = null;
		try {
			shown = raw.getScriptNameOrSourceURL();
		} catch {
			// no script url
		}
		if (shown) {
			try {
				return scrubPrefixUrls(
					Array_join(
						String_split(origin, shown),
						unrewriteUrl(shown, client.context),
					),
					client,
				);
			} catch {
				return scrubPrefixUrls(origin, client);
			}
		}
		return scrubPrefixUrls(origin, client);
	});
	defineCallSiteMethod("toString", function () {
		return formatRawCallSite(requireRawSite(this));
	});
	for (let i = 0; i < PASSTHROUGH_CALLSITE_METHODS.length; i++) {
		const method = PASSTHROUGH_CALLSITE_METHODS[i];
		defineCallSiteMethod(method, function () {
			const raw = requireRawSite(this);
			const fn = raw[method];
			return typeof fn === "function" ? Reflect_apply(fn, raw, []) : undefined;
		});
	}

	const wrapCallSite = (raw: any): object => {
		if (!unproxiedCallSiteProto && raw && typeof raw === "object") {
			unproxiedCallSiteProto = true;
			try {
				const proto = Object_getPrototypeOf(raw);
				if (proto) {
					for (let i = 0; i < callSiteMethods.length; i++) {
						const entry = callSiteMethods[i];
						const real = proto[entry[0]];
						if (typeof real === "function") {
							client.box.unproxy.set(entry[1], real);
						}
					}
				}
			} catch {
				// Leave proxies unmapped if the CallSite prototype cannot be read
			}
		}
		const wrapper = Object_create(callSiteProto);
		rawSiteByWrapper.set(wrapper, raw);
		return wrapper;
	};

	let userPrepareStackTrace:
		| ((error: any, frames: any[]) => unknown)
		| undefined;
	let inUserPrepareStackTrace = false;
	const closure = (error: any, frames: any[]) => {
		// scramjet reading a stack for itself wants the CallSites, not the string
		// a page gets. this formatter stays installed as the accessor, so this
		// marker is the fast path past it - see `shared/incumbency.ts`
		if (error && error[RAWFRAMES]) return frames;

		// Store numeric indices rather than raw CallSites in an Array so a
		// page-installed setter on `Array.prototype[0]` can never intercept a
		// raw CallSite and read proxied URLs.
		const survivingIndices: number[] = [];
		for (let i = 0; i < frames.length; i++) {
			let file: string | null = null;
			try {
				file = frames[i].getFileName();
			} catch {
				// a frame with no file - eval, or native code - is kept as-is
			}

			// strip stack frames including scramjet handlers from the trace
			if (
				file &&
				isOwnScript(file, client.config.maskedfiles, client.context.prefix)
			) {
				continue;
			}
			survivingIndices[survivingIndices.length] = i;
		}

		if (userPrepareStackTrace && !inUserPrepareStackTrace) {
			const wrappedFrames: object[] = [];
			for (let i = 0; i < survivingIndices.length; i++) {
				wrappedFrames[i] = wrapCallSite(frames[survivingIndices[i]]);
			}
			inUserPrepareStackTrace = true;
			try {
				return Reflect_apply(userPrepareStackTrace, client.global.Error, [
					error,
					wrappedFrames,
				]);
			} finally {
				inUserPrepareStackTrace = false;
			}
		}

		// V8 calls this *to produce* `error.stack`, so build the string the way
		// the default formatter does: `Error.prototype.toString` for the header,
		// then one "\n    at <frame>" per surviving frame.
		let stack: string;
		try {
			stack = Reflect_apply(Error_prototype_toString, error, []);
		} catch (formatError) {
			// Match V8's AppendErrorString fallback, including a second failure
			// while formatting the exception thrown by a name/message getter.
			// https://github.com/v8/v8/blob/main/src/execution/messages.cc
			try {
				stack =
					"<error: " +
					Reflect_apply(Error_prototype_toString, formatError, []) +
					">";
			} catch {
				stack = "<error>";
			}
		}

		for (let i = 0; i < survivingIndices.length; i++) {
			stack += "\n    at " + formatRawCallSite(frames[survivingIndices[i]]);
		}

		return stack;
	};

	// V8's `ErrorUtils::FormatStackTrace` checks `IsJSFunction(prepareStackTrace)`
	// rather than `IsCallable`, so the value returned by the getter must be a real
	// JSFunction (not a Proxy). Registering a callable Proxy stand-in in
	// `client.box.unproxy` keeps `Function.prototype.toString` returning
	// `"function () { [native code] }"` across every realm sharing `client.box`
	// while still letting V8 invoke `closure` on every error.
	Object_defineProperty(closure, "name", {
		value: "prepareStackTrace",
		configurable: true,
	});
	Object_defineProperty(closure, "length", {
		value: 2,
		configurable: true,
	});
	const maskedFormatter = nativeProxy(function () {}, "prepareStackTrace", 2);
	client.box.unproxy.set(closure, maskedFormatter);

	const getPrepareStackTrace = nativeProxy(
		function () {
			return closure;
		},
		"get prepareStackTrace",
		0,
	);
	const setPrepareStackTrace = nativeProxy(
		function (value: unknown) {
			if (value === closure || typeof value !== "function") {
				userPrepareStackTrace = undefined;
				return;
			}
			userPrepareStackTrace = value as (error: any, frames: any[]) => unknown;
		},
		"set prepareStackTrace",
		1,
	);

	Object_defineProperty(client.global.Error, "prepareStackTrace", {
		get: getPrepareStackTrace,
		set: setPrepareStackTrace,
		enumerable: false,
		configurable: true,
	});
	if (client.global.Error === SnapshotError) {
		setRawFramesFormatterInstalled(true);
	}
}
