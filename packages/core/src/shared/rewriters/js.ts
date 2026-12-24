import { flagEnabled, ScramjetContext } from "@/shared";
import { URLMeta } from "@rewriters/url";

import { getRewriter, JsRewriterOutput } from "@rewriters/wasm";
import { realmScriptFor } from "@rewriters/realm";
import {
	TextDecoder_decode,
	Crypto_getRandomValues,
	Function_hasInstance,
	_Uint8Array,
	Object_keys,
	Performance_now,
	String,
	String_indexOf,
	WebAssembly_RuntimeError,
} from "../snapshot";
import { incumbencyMode } from "@/shared/incumbency";
import type { ScramjetClient } from "@client/index";
import { registerRewrites } from "@client/shared/sourcemaps";
import { Tap } from "@/Tap";
import { QP } from "@/fetch/parse";

/** A private PST registration ID, generated independently for each rewrite. */
const SCRIPT_ID_BYTES = 16;
const HEX = "0123456789abcdef";

function genScriptId(): string {
	const bytes = Crypto_getRandomValues(new _Uint8Array(SCRIPT_ID_BYTES));
	let id = "";
	for (let i = 0; i < SCRIPT_ID_BYTES; i++) {
		id += HEX[bytes[i] >> 4] + HEX[bytes[i] & 0xf];
	}
	return id;
}

type RewriterResult = {
	js: string | Uint8Array;
	map: Uint8Array | null;
	tag: string;
	errors: string[];
};
function rewriteJsWasm(
	input: string | Uint8Array,
	source: string | null,
	context: ScramjetContext,
	meta: URLMeta,
	isModule: boolean,
	inlineSourcemap: boolean,
	handlerPrelude = "",
): RewriterResult {
	const [rewriter, release, discard] = getRewriter(context, meta);

	let poisoned = false;
	try {
		const flagsobj = {};
		for (const flag of Object_keys(context.config.flags)) {
			flagsobj[flag] = flagEnabled(flag as any, context);
		}
		// the one flag that is not a boolean, and the rewriter wants the mode this
		// engine can actually do rather than the one that was configured
		flagsobj["incumbency"] = incumbencyMode(context);
		flagsobj["inlineSourcemap"] = inlineSourcemap;
		flagsobj["scriptId"] = genScriptId();
		// the module's imports are the document's or worker's requests: its own
		// origin, not that of a <base> it may have, nor of the module itself
		flagsobj["initiatorOrigin"] = meta.initiatorOrigin ?? meta.origin.origin;
		flagsobj["handlerPrelude"] = handlerPrelude;

		let out: JsRewriterOutput;
		const before = Performance_now();
		const globals = {
			...context.config.globals,
			prefix: context.prefix.pathname,
			// the names `rewriteUrl` stamps a module's URL with, which a keyed
			// build renames, so an `import` reaches the same URL either way
			moduleparam: QP.isModule,
			originparam: QP.initiatorOrigin,
		};
		if (typeof input === "string") {
			out = rewriter.rewrite_js(
				globals,
				flagsobj,
				context.interface.codecEncode,
				input,
				meta.base.href,
				source || "(unknown)",
				isModule,
			);
		} else {
			out = rewriter.rewrite_js_bytes(
				globals,
				flagsobj,
				context.interface.codecEncode,
				input,
				meta.base.href,
				source || "(unknown)",
				isModule,
			);
		}
		if (flagEnabled("rewriterLogs", context)) {
			dbg.time(meta, before, `oxc rewrite for "${source || "(unknown)"}"`);
		}

		const { js, map, scramtag, errors } = out;

		return {
			js: typeof input === "string" ? TextDecoder_decode(js) : js,
			tag: scramtag,
			map,
			errors,
		};
	} catch (err) {
		const msg = String((err as any)?.message ?? err);
		if (
			Function_hasInstance(WebAssembly_RuntimeError, err) ||
			String_indexOf(msg, "Already rewriting") !== -1 ||
			String_indexOf(msg, "unreachable") !== -1
		) {
			poisoned = true;
			discard();
		}
		throw err;
	} finally {
		if (!poisoned) release();
	}
}

export function rewriteJsInner(
	js: string | Uint8Array,
	url: string | null,
	context: ScramjetContext,
	meta: URLMeta,
	isModule = false,
) {
	return rewriteJsWasm(js, url, context, meta, isModule, true);
}

export function rewriteJs(
	js: string | Uint8Array,
	url: string | null,
	context: ScramjetContext,
	meta: URLMeta,
	isModule = false,
	/**
	 * The client rewriting the script, when a client is. It is handed the
	 * sourcemap directly. Without one - the service worker, or code shared
	 * with it - the map goes in the script's prelude, and the script hands it
	 * to its client itself when it runs.
	 */
	client?: ScramjetClient,
	/** see {@link eventHandlerPrelude} */
	handlerPrelude = "",
	/** the body of an event handler content attribute, not a whole script */
	functionBody = false,
): string | Uint8Array {
	// In realm mode the page's script is not rewritten at all. The wasm rewriter,
	// the sourcemap push and the code hooks below are skipped, so nothing parses
	// or alters the page's source.
	if (flagEnabled("realmExecution", context)) {
		return realmScriptFor(context.config, js, url, isModule, functionBody);
	}

	let rewritten = false;
	try {
		const res = rewriteJsWasm(
			js,
			url,
			context,
			meta,
			isModule,
			!client,
			handlerPrelude,
		);

		if (client && flagEnabled("sourcemaps", context)) {
			registerRewrites(client, res.map, res.tag);
		}

		if (flagEnabled("rewriterLogs", context)) {
			for (const error of res.errors) {
				dbg.error("oxc parse error", error);
			}
		}

		rewritten = true;
		// code plugins see the rewritten script, as text, before anything runs it
		const hooks = context.hooks?.rewriter.code;
		if (hooks) {
			const result = {
				source:
					typeof res.js === "string"
						? res.js
						: (TextDecoder_decode(res.js) as string),
			};
			Tap.dispatchSync(
				hooks.javascript,
				{ url, meta, isModule, functionBody },
				result,
			);

			return result.source;
		}

		return res.js;
	} catch (err) {
		// a plugin that failed is not a script that failed to parse, and
		// falling back to the page's own text would run it unrewritten
		if (rewritten) throw err;
		dbg.warn(
			"failed rewriting js for",
			url || "(unknown)",
			err.message,
			typeof js !== "string" ? TextDecoder_decode(js) : js,
		);
		if (flagEnabled("allowInvalidJs", context)) {
			return js;
		} else {
			throw err;
		}
	}
}

export async function rewriteJsAsync(
	js: string | Uint8Array,
	url: string | null,
	context: ScramjetContext,
	meta: URLMeta,
	isModule = false,
	client?: ScramjetClient,
	handlerPrelude = "",
	functionBody = false,
): Promise<string | Uint8Array> {
	if (flagEnabled("realmExecution", context)) {
		return realmScriptFor(context.config, js, url, isModule, functionBody);
	}

	let rewritten = false;
	try {
		const res = rewriteJsWasm(
			js,
			url,
			context,
			meta,
			isModule,
			!client,
			handlerPrelude,
		);

		if (client && flagEnabled("sourcemaps", context)) {
			registerRewrites(client, res.map, res.tag);
		}

		if (flagEnabled("rewriterLogs", context)) {
			for (const error of res.errors) {
				dbg.error("oxc parse error", error);
			}
		}

		rewritten = true;
		const hooks = context.hooks?.rewriter.code;
		if (hooks) {
			const result = {
				source:
					typeof res.js === "string"
						? res.js
						: (TextDecoder_decode(res.js) as string),
			};
			const ctx = { url, meta, isModule, functionBody };
			// Async code-rewriter taps run before sync javascript taps; sync tappers that run after
			// hardening can still inspect or skip via their own source tracking.
			await Tap.dispatchSeries(hooks.javascriptAsync, ctx, result);
			Tap.dispatchSync(hooks.javascript, ctx, result);
			return result.source;
		}

		return res.js;
	} catch (err) {
		if (rewritten) throw err;
		dbg.warn(
			"failed rewriting js for",
			url || "(unknown)",
			err.message,
			typeof js !== "string" ? TextDecoder_decode(js) : js,
		);
		if (flagEnabled("allowInvalidJs", context)) {
			return js;
		} else {
			throw err;
		}
	}
}
