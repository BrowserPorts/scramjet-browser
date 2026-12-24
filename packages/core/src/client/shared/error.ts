import { unrewriteUrl } from "@rewriters/url";
import { ScramjetClient } from "@client/index";
import { isOwnScript } from "@client/nativeerror";
import { pstAvailable } from "@/shared/incumbency";
import { RAWFRAMES } from "@/symbols";
import {
	Array_join,
	Error_prototype_toString,
	Object_defineProperty,
	Object_getOwnPropertyDescriptor,
	Reflect_apply,
	String,
	String_indexOf,
	String_slice,
	String_split,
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

export default function (client: ScramjetClient, _self: Self) {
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

	// v8 only. all we need to do is clean the scramjet urls from stack traces
	const closure = (error: any, frames: any[]) => {
		// scramjet reading a stack for itself wants the CallSites, not the string
		// a page gets. this formatter refuses to be replaced, so this marker is
		// the only way past it - see `shared/incumbency.ts`
		if (error && error[RAWFRAMES]) return frames;

		// V8 calls this *to produce* `error.stack`, so reading `error.stack` here
		// is re-entrant - it comes back already formatted by the default
		// formatter, which is how this used to work and why the CallSite list was
		// only ever mined for filenames. Build the string the way the default
		// formatter does instead: `Error.prototype.toString` for the header,
		// which is what V8 uses for a DOMException as much as for an Error, then
		// one "\n    at <frame>" per surviving frame.
		//
		// the header itself must not be allowed to throw: a page can define a
		// throwing `name` or `message` getter, and this runs while V8 is already
		// producing a stack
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

		for (let i = 0; i < frames.length; i++) {
			let file: string | null = null;
			// what the frame is *named*, which is the `//# sourceURL` when the
			// script has one and the resource URL when it does not. `getFileName`
			// is always the resource URL, so it decides whether the frame is ours
			// to drop, but it is not the string the frame text contains
			let shown: string | null = null;
			try {
				file = frames[i].getFileName();
				shown = frames[i].getScriptNameOrSourceURL();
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

			let frame = String(frames[i]);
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
			frame = scrubPrefixUrls(frame, client);

			stack += "\n    at " + frame;
		}

		return stack;
	};

	// TODO: look into making this nonconfigurable?
	Object_defineProperty(client.global.Error, "prepareStackTrace", {
		get() {
			// this is a funny js quirk. the getter is ran every time you type something in console
			return closure;
		},
		set() {
			// just ignore it if a site tries setting their own. not much we can really do
		},
		enumerable: false,
		configurable: true,
	});
}
