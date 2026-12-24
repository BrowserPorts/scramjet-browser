import { rewriteJs } from "@rewriters/js";
import { ScramjetClient } from "@client/index";
import {
	Object_defineProperty,
	String,
	String_indexOf,
} from "@/shared/snapshot";
import { isTrustedScript, trustedEvalString } from "@client/trustedtypes";
import { assertEvalAllowed } from "@client/csp";

function rewriteEvalSource(
	client: ScramjetClient,
	js: string,
	label: string,
): string | Uint8Array {
	try {
		return rewriteJs(js, label, client.context, client.meta, false, client);
	} catch (err: any) {
		const msg = String(err?.message ?? err);
		if (String_indexOf(msg, "oxc panicked in parser") !== -1) {
			const global = new client.native.window(client.global);
			throw new global.SyntaxError(msg);
		}
		throw err;
	}
}

// Direct eval is only rewritten into a call to this helper in rewritten code
export const enabled = (client: ScramjetClient) =>
	!client.flagEnabled("realmExecution");

export default function (client: ScramjetClient, self: Self) {
	// used for proxying *direct eval*
	// eval("...") -> eval($scramjet$rewrite("..."))
	const rewriteFn = function (js: any) {
		// if eval is called on anything other than a string, we should just return it unchanged
		// the one exception is TrustedScript, which can just be stringified and rewritten
		if (typeof js !== "string" && !isTrustedScript(client, js)) return js;
		js = trustedEvalString(client, js);
		assertEvalAllowed(client);

		return rewriteEvalSource(client, js, "(direct eval proxy)");
	};
	client.box.shimValues.add(rewriteFn);
	Object_defineProperty(self, client.config.globals.rewritefn, {
		value: rewriteFn,
		writable: false,
		configurable: false,
		enumerable: false,
	});
}

export function createIndirectEval(client: ScramjetClient) {
	const indirection = client.global.eval;
	const proxy = new Proxy(client.global.eval, {
		apply(_target, _thisArg, args) {
			let js = args[0];
			// > If the argument of eval() is not a string, eval() returns the argument unchanged
			// the one exception is TrustedScript, which can just be stringified and rewritten
			if (typeof js !== "string" && !isTrustedScript(client, js)) return js;
			js = trustedEvalString(client, js);
			assertEvalAllowed(client);

			return indirection(
				rewriteEvalSource(client, js, "(indirect eval proxy)") as string,
			);
		},
	});
	client.box.unproxy.set(proxy, client.global.eval);

	return proxy;
}
