import { rewriteJs } from "@rewriters/js";
import { ScramjetClient, ProxyCtx, Proxy } from "@client/index";
import { assertEvalAllowed } from "@client/csp";
import { trustedString } from "@client/trustedtypes";
import {
	Function_toString,
	Object_getPrototypeOf,
	Object_setPrototypeOf,
	TextDecoder_decode,
} from "@/shared/snapshot";

function rewriteFunction<T extends string, U extends "construct" | "apply">(
	ctx: ProxyCtx<T, U>,
	client: ScramjetClient,
	NativeFunction: FunctionConstructor,
) {
	// CreateDynamicFunction converts arguments before the host CSP check, but
	// parses them afterwards. Letting the native constructor parse first would
	// incorrectly return SyntaxError instead of the policy's EvalError.
	// https://tc39.es/ecma262/#sec-createdynamicfunction
	for (let i = 0; i < ctx.args.length; i++) {
		if (typeof ctx.args[i] === "symbol") {
			const global = new client.native.window(client.global);
			throw new global.TypeError("Cannot convert a Symbol value to a string");
		}
		ctx.args[i] = trustedString(
			client,
			ctx.args[i],
			"TrustedScript",
			"Function",
		);
	}
	assertEvalAllowed(client);
	const nativeFn = ctx.call();
	const stringifiedFunction = Function_toString(nativeFn);

	// Always compile the outer wrapper through the base Function constructor:
	// compiling through AsyncFunction / GeneratorFunction / AsyncGeneratorFunction
	// and invoking `()` would return a Promise / Generator instead of the function.
	const rewritten = rewriteJs(
		`return ${stringifiedFunction}`,
		"(function proxy)",
		client.context,
		client.meta,
		false,
		client,
	);
	const content =
		typeof rewritten === "string" ? rewritten : TextDecoder_decode(rewritten);
	const result = NativeFunction(content)();

	// Preserve subclass prototypes (`class MyFn extends Function {}`) from nativeFn.
	const nativeProto = Object_getPrototypeOf(nativeFn);
	if (nativeProto !== Object_getPrototypeOf(result)) {
		Object_setPrototypeOf(result, nativeProto);
	}

	ctx.return(result);
}

// The page's functions and string timers belong to its realm, and compiling text in this one
// would need the 'unsafe-eval' that realm mode's policy withholds
export const enabled = (client: ScramjetClient) =>
	!client.flagEnabled("realmExecution");

export default function (client: ScramjetClient, _self: Self) {
	const nWindow = new client.native.window(client.global);
	const NativeFunction = nWindow.Function;

	const handler: Proxy = {
		apply(ctx: ProxyCtx) {
			rewriteFunction(ctx, client, NativeFunction);
		},
		construct(ctx) {
			rewriteFunction(ctx, client, NativeFunction);
		},
	};

	client.Proxy("Function", handler);

	const RawFunction = nWindow.eval("(function () {})").constructor;
	const RawAsyncFunction = nWindow.eval("(async function () {})").constructor;
	const RawGeneratorFunction = nWindow.eval("(function* () {})").constructor;
	const RawAsyncGeneratorFunction = nWindow.eval(
		"(async function* () {})",
	).constructor;

	client.RawProxy(RawFunction.prototype, "constructor", handler);
	client.RawProxy(RawAsyncFunction.prototype, "constructor", handler);
	client.RawProxy(RawGeneratorFunction.prototype, "constructor", handler);
	client.RawProxy(RawAsyncGeneratorFunction.prototype, "constructor", handler);
}
