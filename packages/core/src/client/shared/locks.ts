import { ScramjetClient } from "@client/index";
import { Arguments, Returns, Type } from "@client/webidl";
import {
	Promise_reject,
	Reflect_apply,
	String,
	String_startsWith,
	String_substring,
	drain,
} from "@/shared/snapshot";

export const enabled = (_client: ScramjetClient, self: Self) =>
	"LockManager" in self && "navigator" in self && "locks" in self.navigator;

export default function (client: ScramjetClient, self: Self) {
	const prefix = () => `${client.scopeOrigin}@`;

	if ("Lock" in self) {
		client.Intercept(
			class extends Lock {
				@Type("DOMString")
				get name(): string {
					const realName = super.name;
					const mapped = client.box.lockNames.get(this);
					if (mapped !== undefined) return mapped;
					const scope = prefix();
					if (String_startsWith(realName, scope)) {
						return String_substring(realName, scope.length);
					}
					return realName;
				}
			},
		);
	}

	client.Intercept(
		class extends LockManager {
			@Returns("Promise<any>")
			// eslint-disable-next-line scramjet-core/intercept-brand-check -- every branch invokes super.request with `this`, enforcing the native LockManager brand check
			request(...args: any[]): Promise<any> {
				// Overloads:
				//   request(name, callback)
				//   request(name, options, callback)
				if (args.length < 2) {
					return Reflect_apply(super.request, this, args) as Promise<any>;
				}
				const rawName = String(args[0]);
				if (String_startsWith(rawName, "-")) {
					// Brand-check via native `query()` before rejecting with NotSupportedError.
					void new client.native.LockManager(this).query().catch(() => {});
					return Promise_reject(
						client.errors.domException("NotSupportedError", {
							execute: "request",
							on: "LockManager",
							detail: "Names cannot start with '-'.",
						}),
					);
				}
				const scopedName = prefix() + rawName;
				const wrapCallback = (cb: unknown) => {
					if (typeof cb !== "function") return cb;
					return (lock: Lock | null) => {
						if (lock && typeof lock === "object") {
							client.box.lockNames.set(lock, rawName);
						}
						return cb(lock);
					};
				};

				if (args.length >= 3) {
					return (super.request as (...a: any[]) => Promise<any>)(
						scopedName,
						args[1],
						wrapCallback(args[2]),
					);
				}
				return (super.request as (...a: any[]) => Promise<any>)(
					scopedName,
					wrapCallback(args[1]),
				);
			}

			@Arguments()
			@Returns("Promise<LockManagerSnapshot>")
			async query(): Promise<LockManagerSnapshot> {
				const snapshot = await super.query();
				const scope = prefix();
				const filter = (list: LockInfo[] | undefined): LockInfo[] => {
					const out: LockInfo[] = [];
					if (!list) return out;
					for (const item of drain(list)) {
						const name = item?.name;
						if (typeof name !== "string" || !String_startsWith(name, scope))
							continue;
						out[out.length] = {
							...item,
							name: String_substring(name, scope.length),
						};
					}
					return out;
				};

				return {
					held: filter(snapshot.held),
					pending: filter(snapshot.pending),
				};
			}
		},
	);
}
