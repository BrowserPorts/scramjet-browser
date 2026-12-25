const STREAM_PORT_MARKER = "$rpc$streamPort";

// Snapshot built-ins before any page script can patch Map/Array/Object prototypes
const Reflect_apply = Reflect.apply;
const Array_isArray = Array.isArray;
const Object_getPrototypeOf = Object.getPrototypeOf;
const Object_keys = Object.keys;
const Object_prototype = Object.prototype;
const Map_get = Map.prototype.get;
const Map_set = Map.prototype.set;
const Map_delete = Map.prototype.delete;

function isDataCloneError(err: unknown): boolean {
	return (
		typeof err === "object" &&
		err !== null &&
		(err as { name?: unknown }).name === "DataCloneError"
	);
}

/**
 * Replaces transferable `ReadableStream`s inside `value` with `{ $rpc$streamPort }`
 * tokens backed by `MessageChannel` pumps, for browsers (WebKit/Firefox) whose
 * `MessagePort.postMessage` cannot transfer `ReadableStream`s directly.
 */
function replaceStreamsWithPorts(
	value: unknown,
	transfer: Transferable[],
): { value: unknown; transfer: Transferable[] } {
	const streamToPort = new Map<ReadableStream, MessagePort>();
	const nextTransfer: Transferable[] = [];

	const pumpStream = (stream: ReadableStream): MessagePort => {
		const existing = streamToPort.get(stream);
		if (existing) return existing;
		const ch = new MessageChannel();
		const sendPort = ch.port1;
		const recvPort = ch.port2;
		streamToPort.set(stream, recvPort);
		const reader = stream.getReader();
		let closed = false;
		const pumpNext = () => {
			if (closed) return;
			reader.read().then(
				({ done, value: chunk }) => {
					if (closed) return;
					if (done) {
						closed = true;
						try {
							sendPort.postMessage({ d: 1 });
						} catch {
							// ignore
						}
						try {
							sendPort.close();
						} catch {
							// ignore
						}
						return;
					}
					try {
						if (chunk instanceof Uint8Array) {
							const copy = new Uint8Array(chunk.byteLength);
							copy.set(chunk);
							sendPort.postMessage({ c: copy }, [copy.buffer]);
						} else {
							sendPort.postMessage({ c: chunk });
						}
					} catch (postErr) {
						closed = true;
						void reader.cancel().catch(() => {});
						try {
							sendPort.postMessage({ e: String(postErr) });
						} catch {
							// ignore
						}
						try {
							sendPort.close();
						} catch {
							// ignore
						}
					}
				},
				(err) => {
					if (closed) return;
					closed = true;
					try {
						sendPort.postMessage({ e: String(err) });
					} catch {
						// ignore
					}
					try {
						sendPort.close();
					} catch {
						// ignore
					}
				},
			);
		};
		sendPort.onmessage = (ev: MessageEvent) => {
			const msg = ev.data;
			if (!msg || typeof msg !== "object") return;
			if (msg.p) {
				pumpNext();
			} else if (msg.x) {
				closed = true;
				void reader.cancel(msg.r).catch(() => {});
				try {
					sendPort.close();
				} catch {
					// ignore
				}
			}
		};
		sendPort.addEventListener("close", () => {
			if (closed) return;
			closed = true;
			void reader.cancel().catch(() => {});
		});
		sendPort.start();
		return recvPort;
	};

	const walk = (node: unknown): unknown => {
		if (
			typeof ReadableStream === "function" &&
			node instanceof ReadableStream
		) {
			return { [STREAM_PORT_MARKER]: pumpStream(node) };
		}
		if (Array.isArray(node)) {
			let changed = false;
			const out = node.map((item) => {
				const mapped = walk(item);
				if (mapped !== item) changed = true;
				return mapped;
			});
			return changed ? out : node;
		}
		if (
			node !== null &&
			typeof node === "object" &&
			Object.getPrototypeOf(node) === Object.prototype
		) {
			const rec = node as Record<string, unknown>;
			let changed = false;
			const out: Record<string, unknown> = {};
			for (const k of Object.keys(rec)) {
				const mapped = walk(rec[k]);
				if (mapped !== rec[k]) changed = true;
				out[k] = mapped;
			}
			return changed ? out : node;
		}
		return node;
	};

	const replaced = walk(value);
	for (const item of transfer) {
		if (
			typeof ReadableStream === "function" &&
			item instanceof ReadableStream
		) {
			const port = streamToPort.get(item);
			if (port) nextTransfer.push(port);
		} else {
			nextTransfer.push(item);
		}
	}
	for (const port of streamToPort.values()) {
		if (!nextTransfer.includes(port)) nextTransfer.push(port);
	}
	return { value: replaced, transfer: nextTransfer };
}

function restoreStreamsFromPorts(value: unknown): unknown {
	if (value === null || typeof value !== "object") return value;
	if (
		STREAM_PORT_MARKER in value &&
		Object.keys(value).length === 1 &&
		(value as Record<string, unknown>)[STREAM_PORT_MARKER] instanceof
			MessagePort
	) {
		const port = (value as Record<string, MessagePort>)[STREAM_PORT_MARKER];
		return new ReadableStream({
			start(controller) {
				port.onmessage = (ev: MessageEvent) => {
					const msg = ev.data;
					if (!msg || typeof msg !== "object") return;
					if ("c" in msg) {
						try {
							controller.enqueue(msg.c);
						} catch {
							try {
								port.postMessage({ x: 1 });
								port.close();
							} catch {
								// ignore
							}
						}
					} else if (msg.d) {
						try {
							controller.close();
						} catch {
							// ignore
						}
						try {
							port.close();
						} catch {
							// ignore
						}
					} else if ("e" in msg) {
						try {
							controller.error(new Error(msg.e));
						} catch {
							// ignore
						}
						try {
							port.close();
						} catch {
							// ignore
						}
					}
				};
				port.addEventListener("close", () => {
					try {
						controller.error(new Error("RPC stream port closed"));
					} catch {
						// ignore
					}
				});
				port.start();
			},
			pull() {
				try {
					port.postMessage({ p: 1 });
				} catch {
					// ignore
				}
			},
			cancel(reason) {
				try {
					port.postMessage({ x: 1, r: String(reason ?? "") });
					port.close();
				} catch {
					// ignore
				}
			},
		});
	}
	if (Array_isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			value[i] = restoreStreamsFromPorts(value[i]);
		}
		return value;
	}
	if (Object_getPrototypeOf(value) === Object_prototype) {
		const rec = value as Record<string, unknown>;
		const keys = Object_keys(rec);
		for (let i = 0; i < keys.length; i++) {
			const k = keys[i];
			rec[k] = restoreStreamsFromPorts(rec[k]);
		}
	}
	return value;
}

export type RpcDescription = {
	[method: string]: [args: any, returnType: any] | [args: any] | [];
};

export type MethodsDefinition<Description extends RpcDescription> = {
	[Method in keyof Description]: (
		...args: Description[Method] extends [infer A, ...any[]] ? [A] : []
	) => Description[Method] extends [any, infer R]
		? Promise<[R, Transferable[]]>
		: Promise<void>;
};

export class RpcHelper<
	Local extends RpcDescription,
	Remote extends RpcDescription,
> {
	counter: number = 0;
	promiseCallbacks: Map<
		number,
		{ resolve: (value: any) => void; reject: (reason?: any) => void }
	> = new Map();
	constructor(
		private methods: MethodsDefinition<Local>,
		private id: string,
		private sendRaw: (data: any, transfer: Transferable[]) => void,
	) {}

	private postWithFallback(
		envelope: Record<string, any>,
		transfer: Transferable[] = [],
	): void {
		try {
			this.sendRaw(envelope, transfer);
		} catch (err) {
			const hasStream =
				typeof ReadableStream === "function" &&
				transfer.some((t) => t instanceof ReadableStream);
			if (!isDataCloneError(err) || !hasStream) {
				throw err;
			}
			const converted = replaceStreamsWithPorts(envelope, transfer);
			this.sendRaw(converted.value, converted.transfer);
		}
	}

	recieve(data: any) {
		if (data === undefined || data === null || typeof data !== "object") return;
		const dt = data[this.id];
		if (dt === undefined || dt === null || typeof dt !== "object") return;

		const type = dt.$type;

		if (type === "response") {
			const token = dt.$token;
			const responseData = restoreStreamsFromPorts(dt.$data);
			const error = dt.$error;
			const cb = Reflect_apply(Map_get, this.promiseCallbacks, [token]);
			if (!cb) return;
			Reflect_apply(Map_delete, this.promiseCallbacks, [token]);
			if (error !== undefined) {
				cb.reject(new Error(error));
			} else {
				cb.resolve(responseData);
			}
		} else if (type === "request") {
			const method = dt.$method as keyof Local;
			const args = restoreStreamsFromPorts(dt.$args) as Local[typeof method][0];
			const handler = this.methods[method] as any;
			// A method this side does not serve, or one that throws before it returns, still answers
			let pending: Promise<any>;
			try {
				pending =
					typeof handler === "function"
						? Promise.resolve(handler(args))
						: Promise.reject(new Error(`Unknown method ${String(method)}`));
			} catch (err) {
				pending = Promise.reject(err);
			}
			pending
				.then((r: any) => {
					this.postWithFallback(
						{
							[this.id]: {
								$type: "response",
								$token: dt.$token,
								$data: r?.[0],
							},
						},
						r?.[1] ?? [],
					);
				})
				.catch((err: any) => {
					console.error(err);
					this.sendRaw(
						{
							[this.id]: {
								$type: "response",
								$token: dt.$token,
								$error: err?.toString() || "Unknown error",
							},
						},
						[],
					);
				});
		}
	}

	call<Method extends keyof Remote>(
		method: Method,
		args: Remote[Method][0],
		transfer: Transferable[] = [],
	): Promise<Remote[Method][1]> {
		const token = this.counter++;
		return new Promise((resolve, reject) => {
			Reflect_apply(Map_set, this.promiseCallbacks, [token, { resolve, reject }]);
			try {
				this.postWithFallback(
					{
						[this.id]: {
							$type: "request",
							$method: method,
							$args: args,
							$token: token,
						},
					},
					transfer,
				);
			} catch (err) {
				this.promiseCallbacks.delete(token);
				reject(err);
			}
		});
	}
}
