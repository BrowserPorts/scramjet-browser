import { ScramjetClient } from "@client/index";
import { Arguments, Returns } from "@client/webidl";
import {
	Object_create,
	Object_defineProperties,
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
	const LockProto =
		typeof self.Lock === "function" ? self.Lock.prototype : null;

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
				const scopedName = prefix() + String(args[0]);
				const wrapCallback = (cb: unknown) => {
					if (typeof cb !== "function") return cb;
					return (lock: Lock | null) => {
						if (lock && typeof lock === "object") {
							const realName = lock.name;
							const scope = prefix();
							if (
								typeof realName === "string" &&
								String_startsWith(realName, scope)
							) {
								const unprefixed = String_substring(realName, scope.length);
								const mode = lock.mode;
								if (LockProto) {
									const wrappedLock = Object_create(LockProto) as Lock;
									Object_defineProperties(wrappedLock, {
										name: {
											value: unprefixed,
											enumerable: true,
											configurable: true,
										},
										mode: {
											value: mode,
											enumerable: true,
											configurable: true,
										},
									});
									return cb(wrappedLock);
								}
								return cb({
									name: unprefixed,
									mode,
								} as Lock);
							}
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
