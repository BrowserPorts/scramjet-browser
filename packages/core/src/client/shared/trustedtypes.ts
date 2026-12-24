import type { ScramjetClient } from "@client/index";
import { policiesFor } from "@client/csp";
import {
	Object_create,
	Object_defineProperty,
	Reflect_get,
	String,
	String_toLowerCase,
	_Set,
	drain,
} from "@/shared/snapshot";

export const enabled = (client: ScramjetClient) =>
	!client.flagEnabled("realmExecution");

export default function (client: ScramjetClient) {
	const createdNames = new _Set<string>();

	const assertPolicyAllowed = (policyName: string): void => {
		const policies = policiesFor(client);
		let anyDirective = false;
		for (let i = 0; i < policies.length; i++) {
			const tokens = policies[i].get("trusted-types");
			if (!tokens) continue;
			anyDirective = true;
			let allowDuplicates = false;
			let allowed = false;
			for (let j = 0; j < tokens.length; j++) {
				const t = tokens[j];
				const lower = String_toLowerCase(t);
				if (lower === "'allow-duplicates'") {
					allowDuplicates = true;
				} else if (lower === "'none'") {
					allowed = false;
					break;
				} else if (t === "*" || t === policyName) {
					allowed = true;
				}
			}
			if (!allowed) {
				const global = new client.native.window(client.global);
				throw new global.TypeError(`Policy "${policyName}" disallowed.`);
			}
			if (!allowDuplicates && createdNames.has(policyName)) {
				const global = new client.native.window(client.global);
				throw new global.TypeError(
					`Policy with name "${policyName}" already exists.`,
				);
			}
		}
		if (anyDirective) {
			// Checked against all policies; record once policy is created.
		}
	};

	client.Proxy("TrustedTypePolicyFactory.prototype.createPolicy", {
		apply(ctx) {
			if (ctx.args.length > 0 && typeof ctx.args[0] !== "symbol") {
				const policyName = String(ctx.args[0]);
				assertPolicyAllowed(policyName);
			}
			const options = ctx.args[1];
			if (
				options === null ||
				(typeof options !== "object" && typeof options !== "function")
			) {
				const policy = ctx.call();
				if (ctx.args.length > 0) createdNames.add(String(ctx.args[0]));
				ctx.return(policy);
				return;
			}
			const callbacks = Object_create(null);
			const dictionary = Object_create(null);
			// Native Web IDL still chooses the lookup order and rejects invalid
			// callbacks. Getters run once, on the original options receiver, and
			// later changes to the options do not change a policy's callbacks.
			for (const name of drain([
				"createHTML",
				"createScript",
				"createScriptURL",
			])) {
				Object_defineProperty(dictionary, name, {
					get() {
						return (callbacks[name] = Reflect_get(options, name, options));
					},
				});
			}
			ctx.args[1] = dictionary;
			const policy = ctx.call();
			if (ctx.args.length > 0) createdNames.add(String(ctx.args[0]));
			client.box.trustedTypeCallbacks.set(policy, callbacks);
			ctx.return(policy);
		},
	});
}
