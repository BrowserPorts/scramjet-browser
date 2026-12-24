import { messageFields } from "@/runtime-identity";
import { ScramjetClient } from "@client/index";
import { Arguments, Constructor, Returns, Type } from "@client/webidl";
import { readWorkerOptions, readWorkletOptions } from "@client/helpers";
import {
	Math_random,
	NativeMessageChannel,
	NativeMessagePort_close,
	Performance_now,
	String,
	String_indexOf,
	String_slice,
	String_startsWith,
	String_substring,
	String_toLowerCase,
	_Set,
	_URL,
	_WeakMap,
} from "@/shared/snapshot";
import type { RemoteTransport } from "@mercuryworkshop/rpc";

export default function (client: ScramjetClient, self: Self) {
	const scoped = (name: string) => `${client.scopeOrigin}@${name}`;
	const workerPorts = new _WeakMap<Worker, () => void>();
	const activeCleanups = new _Set<() => void>();

	if ("window" in self) {
		new client.native.EventTarget(self).addEventListener(
			"pagehide",
			(event: PageTransitionEvent) => {
				if (!event.isTrusted || event.persisted) return;
				activeCleanups.forEach((cleanup) => {
					cleanup();
				});
				activeCleanups.clear();
			},
		);
	}

	/**
	 * The `credentials` signal `rewriteUrl` stamps onto the proxy URL, which the
	 * service worker reads back for `Sec-Fetch-Storage-Access`. Only "include"
	 * is carried: `fetch/headers.ts` treats an absent value as the default the
	 * destination implies, and for these three that default is what the other
	 * two enum members mean.
	 */
	const credentialsOption = (credentials: RequestCredentials) =>
		credentials === "include" ? "include" : undefined;

	// Strip the 2-character creator-COI prefix ("1:" / "0:") we always prepend
	// to dedicated worker names so page scripts see their exact original name.
	// In Chromium `name` and `close` are own members on `self` (DedicatedWorkerGlobalScope),
	// not on `DedicatedWorkerGlobalScope.prototype`, so trap/proxy them directly on `self`.
	if ("DedicatedWorkerGlobalScope" in self) {
		client.Trap("name", {
			get(ctx) {
				const name = ctx.get() as string;
				// `data:` workers are never prefixed, so preserve names like `"1:foo"`.
				if (
					typeof name === "string" &&
					client.url.protocol !== "data:" &&
					(String_startsWith(name, "1:") || String_startsWith(name, "0:"))
				) {
					return String_substring(name, 2);
				}

				return name;
			},
		});
		client.Proxy("close", {
			apply() {
				const transport = client.init.transport as
					| Partial<RemoteTransport>
					| null
					| undefined;
				if (transport && typeof transport.disconnect === "function") {
					transport.disconnect();
				}
			},
		});
	}

	// A shared worker is the one scoped name the page can read back from the
	// inside: `SharedWorkerGlobalScope.name` is the string the constructor was
	// given, so without this a site reads `https://site.example@myworker`.
	if ("SharedWorkerGlobalScope" in self) {
		client.Intercept(
			class extends SharedWorkerGlobalScope {
				@Type("DOMString")
				get name(): string {
					const name = super.name;

					// the origin cannot contain an "@", so the first one is the
					// separator and a name the page put an "@" in survives intact
					return String_substring(name, String_indexOf(name, "@") + 1);
				}
			},
		);
	}

	client.Intercept(
		class extends Worker {
			@Constructor("USVString", "optional WorkerOptions")
			static konstructor(scriptURL: string, options?: WorkerOptions) {
				const init = readWorkerOptions(options);
				const rawUrlStr = String(scriptURL);
				let isDataWorker = String_startsWith(
					String_toLowerCase(rawUrlStr),
					"data:",
				);
				if (!isDataWorker) {
					try {
						isDataWorker = new _URL(rawUrlStr, client.url).protocol === "data:";
					} catch {
						// ignore invalid URL; native Worker constructor will reject
					}
				}
				const coiPrefix = client.virtualCrossOriginIsolated ? "1:" : "0:";
				const worker = new this(
					client.rewriteUrl(scriptURL, {
						destination: "worker",
						isModule: init.type === "module",
						credentials: credentialsOption(init.credentials),
					}),
					{
						...init,
						name: isDataWorker
							? (init.name ?? "")
							: coiPrefix + (init.name ?? ""),
					},
				);

				// Hand the dedicated worker its own controller transport port via
				// the parent's RemoteTransport (when supported) so WebSocket and
				// WebTransport calls inside the worker proxy cleanly.
				const parentTransport = client.init.transport as
					| Partial<RemoteTransport>
					| null
					| undefined;
				if (!isDataWorker) {
					if (
						typeof NativeMessageChannel === "function" &&
						parentTransport &&
						typeof parentTransport.linkWorkerTransport === "function"
					) {
						const channel = new NativeMessageChannel();
						const channelId =
							"w" +
							String(Performance_now()) +
							"-" +
							String_slice(String(Math_random()), 2);
						let cleaned = false;
						const cleanup = () => {
							if (cleaned) return;
							cleaned = true;
							activeCleanups.delete(cleanup);
							if (typeof parentTransport.disconnect === "function") {
								parentTransport.disconnect(channelId);
							}
							try {
								NativeMessagePort_close?.call(channel.port1);
							} catch {
								// ignore
							}
							try {
								NativeMessagePort_close?.call(channel.port2);
							} catch {
								// ignore
							}
						};
						workerPorts.set(worker, cleanup);
						activeCleanups.add(cleanup);

						// Link controller side first; only transfer `port1` once linking
						// succeeds, or deliver a single `{ failed: true }` bootstrap on
						// rejection so queued RPCs fail immediately without leaking a stray
						// message to page listeners.
						parentTransport
							.linkWorkerTransport(channel.port2, channelId, client.url.href)
							.then(
								() => {
									if (cleaned) return;
									try {
										new client.native.Worker(worker).postMessage(
											{
												[messageFields.workerBootstrap]: {
													port: channel.port1,
												},
											},
											[channel.port1],
										);
									} catch {
										cleanup();
									}
								},
								() => {
									cleanup();
									try {
										new client.native.Worker(worker).postMessage({
											[messageFields.workerBootstrap]: { failed: true },
										});
									} catch {
										// ignore
									}
								},
							);
					} else {
						try {
							new client.native.Worker(worker).postMessage({
								[messageFields.workerBootstrap]: { failed: true },
							});
						} catch {
							// ignore
						}
					}
				}

				return worker;
			}

			@Arguments()
			@Returns("undefined")
			terminate(): void {
				const cleanup = workerPorts.get(this);
				if (cleanup) {
					workerPorts.delete(this);
					cleanup();
				}
				super.terminate();
			}
		},
	);

	// sharedworkers can only be constructed from window
	if ("SharedWorker" in self)
		client.Intercept(
			class extends SharedWorker {
				@Constructor("USVString", "optional (DOMString or WorkerOptions)")
				static konstructor(
					scriptURL: string,
					options?: string | WorkerOptions,
				) {
					if (typeof options === "string") {
						return new this(
							client.rewriteUrl(scriptURL, { destination: "sharedworker" }),
							scoped(options),
						);
					}

					const init = readWorkerOptions(options);

					return new this(
						client.rewriteUrl(scriptURL, {
							destination: "sharedworker",
							isModule: init.type === "module",
							credentials: credentialsOption(init.credentials),
						}),
						{ ...init, name: scoped(init.name!) },
					);
				}
			},
		);

	if ("Worklet" in self)
		client.Intercept(
			class extends Worklet {
				@Arguments("USVString", "optional WorkletOptions")
				@Returns("Promise<undefined>")
				async addModule(
					moduleURL: string,
					options?: WorkletOptions,
				): Promise<void> {
					const init = readWorkletOptions(options);

					// a worklet's script is always a module script - there is no
					// classic form to opt into - so the URL has to say so, or the
					// service worker treats it as a classic script and neither the
					// request's mode and credentials nor the rewrite it eventually
					// gets are the ones a module is owed.
					//
					// `destination` is deliberately left to the browser, which
					// reports `audioworklet` / `paintworklet`. Naming `script` here
					// would route the body through the module rewriter, and the
					// result references the `$scramjet$*` helpers - which a
					// `WorkletGlobalScope` does not have and cannot be given, so it
					// would turn a worklet that merely leaks URLs into one that
					// throws on load.
					return super.addModule(
						client.rewriteUrl(moduleURL, {
							isModule: true,
							credentials: credentialsOption(init.credentials),
						}),
						init,
					);
				}
			},
		);
}
