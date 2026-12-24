import { flagEnabled, type ScramjetContext } from "@/shared";
import { providers, type ScramjetProviders } from "@/shared/providers";
import { String, String_indexOf } from "@/shared/snapshot";
import { realmScriptFor } from "@rewriters/realm";

/**
 * Guaranteed parse-time SyntaxError stub emitted when oxc refuses unparseable
 * JavaScript in HTML/DOM/URL contexts (`<script>`, `on*`, `javascript:`).
 * Never executes any unrewritten input (fail-closed) while matching browser
 * behavior where setting invalid syntax does not throw synchronously and
 * instead fires a SyntaxError when compiled.
 */
export const SYNTAX_ERROR_STUB = "}";

export function isOxcParsePanic(err: unknown): boolean {
	const msg = String((err as { message?: unknown })?.message ?? err);
	return String_indexOf(msg, "oxc panicked in parser") !== -1;
}

/**
 * What rewrites script text met in markup and URLs: inline scripts, event
 * handler attributes and `javascript:` URLs. Builds without the wasm rewriter
 * register none, and then that text stays as it is. In realm mode the built-in
 * stubs answer whether or not a rewriter is registered, because script text
 * left as it is would run in this document's own realm.
 */
export function scriptTextRewriter(
	context: ScramjetContext,
): ScramjetProviders["rewriteJs"] {
	if (!flagEnabled("realmExecution", context)) {
		return providers().rewriteJs;
	}
	return (
		js,
		url,
		scriptContext,
		_scriptMeta,
		isModule = false,
		functionBody = false,
	) => realmScriptFor(scriptContext.config, js, url, isModule, functionBody);
}
