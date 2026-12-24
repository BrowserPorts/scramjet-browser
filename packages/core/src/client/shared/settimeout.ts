import { rewriteJs } from "@rewriters/js";
import { GlobalScope, ScramjetClient } from "@client/index";
import { assertEvalAllowed } from "@client/csp";
import { trustedString } from "@client/trustedtypes";
import { TextDecoder_decode, Reflect_apply } from "@/shared/snapshot";
import { Arguments, Returns } from "@client/webidl";

// The page's functions and string timers belong to its realm, and compiling text in this one
// would need the 'unsafe-eval' that realm mode's policy withholds
export const enabled = (client: ScramjetClient) =>
	!client.flagEnabled("realmExecution");

export default function (client: ScramjetClient, _self: Self) {
	/**
	 * `(handler, timeout, ...args)` as one array for `Reflect_apply`. Spreading
	 * `args` into the call would run the page-replaceable iteration protocol,
	 * so the timer need not be called with what the coercion approved.
	 */
	const timerArguments = (
		handler: TimerHandler,
		timeout: number | undefined,
		args: any[],
	) => {
		const call: any[] = [handler, timeout];
		for (let i = 0; i < args.length; i++) call[i + 2] = args[i];

		return call;
	};

	const rewriteHandler = (
		handler: TimerHandler,
		sink: "Window setTimeout" | "Window setInterval",
	): TimerHandler | null => {
		if (typeof handler === "function") return handler;

		const source = trustedString(client, handler, "TrustedScript", sink);
		try {
			assertEvalAllowed(client);
		} catch {
			// Per HTML timer init steps, a CSP-blocked string timer returns 0
			// without throwing to the caller.
			return null;
		}

		const rewritten = rewriteJs(
			source,
			"(setTimeout string eval)",
			client.context,
			client.meta,
			false,
			client,
		);

		return typeof rewritten === "string"
			? rewritten
			: TextDecoder_decode(rewritten);
	};

	// https://html.spec.whatwg.org/multipage/timers-and-user-prompts.html#timers
	client.Intercept(
		class extends GlobalScope {
			@Arguments(
				"TimerHandler",
				"optional long timeout = 0",
				"any... arguments",
			)
			@Returns("long")
			static setTimeout(
				handler: TimerHandler,
				timeout?: number,
				...args: any[]
			): number {
				const nativeSetTimeout = new client.native.window(this).setTimeout;
				const prepared = rewriteHandler(handler, "Window setTimeout");
				if (prepared === null) return 0;

				return Reflect_apply(
					nativeSetTimeout,
					null,
					timerArguments(prepared, timeout, args),
				);
			}

			@Arguments(
				"TimerHandler",
				"optional long timeout = 0",
				"any... arguments",
			)
			@Returns("long")
			static setInterval(
				handler: TimerHandler,
				timeout?: number,
				...args: any[]
			): number {
				const nativeSetInterval = new client.native.window(this).setInterval;
				const prepared = rewriteHandler(handler, "Window setInterval");
				if (prepared === null) return 0;

				return Reflect_apply(
					nativeSetInterval,
					null,
					timerArguments(prepared, timeout, args),
				);
			}
		},
	);
}
