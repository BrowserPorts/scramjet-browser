import {
	ArrayBuffer_isView,
	ArrayBuffer_prototype_byteLength,
	Array_from,
	Error,
	Math_max,
	NativeMessageChannel,
	NativeMessagePort_close,
	NativeMessagePort_postMessage,
	NativeMessagePort_start,
	Number,
	Number_isFinite,
	Object_defineProperty,
	Object_setPrototypeOf,
	Promise_then,
	Reflect_apply,
	String,
	String_split,
	String_toLowerCase,
	TextDecoder_decode,
	TextEncoder_encode,
	TypeError,
	_Map,
	_Set,
	_Uint8Array,
	_URL,
} from "@/shared/snapshot";
import { ScramjetClient } from "@client/index";
import { idlDictionary, idlUSVString } from "@client/webidl";
import type {
	RemoteTransport,
	WebTransportSessionMessage,
	WebTransportStreamMessage,
} from "@mercuryworkshop/rpc";

const STREAM_WRITE_HWM_BYTES = 256 * 1024;
const STREAM_READ_CREDIT_BYTES = 256 * 1024;
const DEFAULT_DATAGRAM_HWM = 256;
const MAX_CLOSE_REASON_BYTES = 1024;

export type FakeWebTransportState = {
	url: string;
	ready: Promise<void>;
	closed: Promise<{ closeCode: number; reason: string }>;
	draining: Promise<void>;
	reliability: "pending" | "reliable-only" | "supports-unreliable";
	congestionControl: "default" | "throughput" | "low-latency";
	protocol: string;
	datagrams: unknown;
	incomingBidirectionalStreams: ReadableStream<unknown>;
	incomingUnidirectionalStreams: ReadableStream<ReadableStream<Uint8Array>>;
	getStats: () => Promise<Record<string, unknown>>;
	createBidirectionalStream: (options?: { sendOrder?: number }) => Promise<{
		readable: ReadableStream<Uint8Array>;
		writable: WritableStream<Uint8Array>;
	}>;
	createUnidirectionalStream: (options?: {
		sendOrder?: number;
	}) => Promise<WritableStream<Uint8Array>>;
	close: (info?: { closeCode?: number; reason?: string }) => void;
};

function isArrayBufferValue(value: unknown): value is ArrayBuffer {
	if (typeof value !== "object" || value === null) return false;
	try {
		Reflect_apply(ArrayBuffer_prototype_byteLength, value, []);
		return true;
	} catch {
		return false;
	}
}

function toBytes(source: unknown): Uint8Array {
	if (isArrayBufferValue(source)) return new _Uint8Array(source);
	if (ArrayBuffer_isView(source)) {
		return new _Uint8Array(source.buffer, source.byteOffset, source.byteLength);
	}
	throw new TypeError("Expected BufferSource");
}

function transferableCopy(bytes: Uint8Array): {
	data: Uint8Array;
	transfer: Transferable[];
} {
	const copy = new _Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return { data: copy, transfer: [copy.buffer] };
}

function clampCloseReason(reason: string): string {
	const encoded = TextEncoder_encode(reason);
	if (encoded.byteLength <= MAX_CLOSE_REASON_BYTES) return reason;
	let end = MAX_CLOSE_REASON_BYTES;
	// Never split a multi-byte UTF-8 sequence (avoids U+FFFD replacement bytes)
	while (end > 0 && (encoded[end] & 0xc0) === 0x80) {
		end--;
	}
	if (end > 0) {
		const b = encoded[end - 1];
		const expectedLen =
			(b & 0x80) === 0
				? 1
				: (b & 0xe0) === 0xc0
					? 2
					: (b & 0xf0) === 0xe0
						? 3
						: (b & 0xf8) === 0xf0
							? 4
							: 1;
		if (end - 1 + expectedLen > MAX_CLOSE_REASON_BYTES) {
			end--;
		}
	}
	return TextDecoder_decode(encoded.subarray(0, end));
}

function extractStreamErrorCode(reason: unknown): number {
	if (typeof reason === "number" && Number_isFinite(reason)) {
		return reason >>> 0;
	}
	if (reason && typeof reason === "object" && "streamErrorCode" in reason) {
		const code = (reason as { streamErrorCode?: unknown }).streamErrorCode;
		if (typeof code === "number" && Number_isFinite(code)) {
			return code >>> 0;
		}
	}
	return 0;
}

function errorMessage(err: unknown): string {
	if (err && typeof err === "object" && "message" in err) {
		const msg = (err as { message?: unknown }).message;
		if (typeof msg === "string") return msg;
	}
	return String(err ?? "");
}

export const enabled = (_client: ScramjetClient, self: Self) =>
	"WebTransport" in self;

export default function (client: ScramjetClient, self: Self) {
	const {
		Promise: RealmPromise,
		ReadableStream: RealmReadableStream,
		WritableStream: RealmWritableStream,
		DOMException: RealmDOMException,
		TypeError: RealmTypeError,
		Uint8Array: RealmUint8Array,
		ByteLengthQueuingStrategy: RealmByteLengthQueuingStrategy,
		queueMicrotask: realmQueueMicrotask,
	} = self;

	const toRealmBytes = (raw: Uint8Array | ArrayBufferLike): Uint8Array => {
		if (ArrayBuffer_isView(raw)) {
			return new RealmUint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
		}
		return new RealmUint8Array(raw);
	};

	const postPort = (
		port: MessagePort,
		msg: unknown,
		transfer?: Transferable[],
	): void => {
		if (!NativeMessagePort_postMessage) return;
		Reflect_apply(NativeMessagePort_postMessage, port, [msg, transfer ?? []]);
	};

	const closePortSafe = (port: MessagePort | null | undefined): void => {
		if (!port || !NativeMessagePort_close) return;
		try {
			Reflect_apply(NativeMessagePort_close, port, []);
		} catch {
			// ignore
		}
	};
	const WebTransportCtor = (self as unknown as { WebTransport: any })
		.WebTransport;
	const WebTransportErrorCtor = (self as unknown as { WebTransportError?: any })
		.WebTransportError;
	if (typeof WebTransportCtor !== "function") return;
	const WebTransport_prototype = WebTransportCtor.prototype;

	const makeWtError = (
		message: string,
		source: "session" | "stream" = "session",
		streamErrorCode: number | null = null,
	): Error => {
		if (typeof WebTransportErrorCtor === "function") {
			try {
				return new WebTransportErrorCtor(message, {
					source,
					...(streamErrorCode !== null ? { streamErrorCode } : {}),
				});
			} catch {
				// older signature fallback
				try {
					return new WebTransportErrorCtor(message);
				} catch {
					// fall through
				}
			}
		}
		const err = new RealmDOMException(message, "NetworkError") as Error & {
			source?: string;
			streamErrorCode?: number | null;
		};
		err.source = source;
		err.streamErrorCode = streamErrorCode;
		return err;
	};

	const parseWebTransportUrl = (rawUrl: string): _URL => {
		let parsed: _URL;
		try {
			parsed = new _URL(rawUrl, client.meta.base.href);
		} catch {
			throw client.errors.domException("SyntaxError", {
				construct: "WebTransport",
				detail: `The URL '${rawUrl}' is invalid.`,
			});
		}
		if (parsed.protocol !== "https:") {
			throw client.errors.domException("SyntaxError", {
				construct: "WebTransport",
				detail: `The URL's scheme must be 'https'. '${parsed.protocol}' is not allowed.`,
			});
		}
		if (String_split(parsed.href, "#").length > 1) {
			throw client.errors.domException("SyntaxError", {
				construct: "WebTransport",
				detail: "Fragment identifiers are not allowed in WebTransport URLs.",
			});
		}
		return parsed;
	};

	const parseCertificateHashes = (
		rawHashes: unknown,
	): Uint8Array[] | undefined => {
		if (rawHashes === undefined) return undefined;
		if (typeof rawHashes !== "object" || rawHashes === null) {
			throw new RealmTypeError(
				"Failed to construct 'WebTransport': serverCertificateHashes must be iterable",
			);
		}
		const entries = Array_from(rawHashes as Iterable<unknown>);
		if (entries.length === 0) return undefined;
		const out: Uint8Array[] = [];
		for (let i = 0; i < entries.length; i++) {
			const entry = idlDictionary(entries[i], "WebTransportHash");
			const alg =
				entry.algorithm === undefined
					? ""
					: String_toLowerCase(idlUSVString(entry.algorithm));
			if (alg !== "sha-256") {
				throw new RealmDOMException(
					`Unsupported serverCertificateHashes algorithm '${alg}'`,
					"NotSupportedError",
				);
			}
			let bytes: Uint8Array;
			try {
				bytes = toBytes(entry.value);
			} catch {
				throw new RealmTypeError(
					"Failed to construct 'WebTransport': serverCertificateHashes value must be a BufferSource",
				);
			}
			if (bytes.byteLength !== 32) {
				throw new RealmTypeError(
					`Failed to construct 'WebTransport': sha-256 hash must be 32 bytes, got ${bytes.byteLength}`,
				);
			}
			out[out.length] = bytes.slice();
		}
		if (out.length === 0) {
			throw new RealmDOMException(
				"No usable serverCertificateHashes provided",
				"NotSupportedError",
			);
		}
		return out;
	};

	const createReadableFromPort = (
		readPort: MessagePort,
		onTrack: (teardown: (err: Error) => void) => () => void,
	): ReadableStream<Uint8Array> => {
		let controllerRef: ReadableStreamDefaultController<Uint8Array> | null =
			null;
		let done = false;
		let untrack: (() => void) | null = null;
		let outstandingCredit = 0;

		const topUpCredit = () => {
			if (done) return;
			const deficit = STREAM_READ_CREDIT_BYTES - outstandingCredit;
			if (deficit <= 0) return;
			outstandingCredit += deficit;
			postPort(readPort, {
				type: "credit",
				bytes: deficit,
			} satisfies WebTransportStreamMessage);
		};

		const finish = (err?: Error) => {
			if (done) return;
			done = true;
			untrack?.();
			untrack = null;
			readPort.onmessage = null;
			closePortSafe(readPort);
			if (controllerRef) {
				try {
					if (err) controllerRef.error(err);
					else controllerRef.close();
				} catch {
					// stream already closed/errored
				}
			}
		};
		untrack = onTrack((err) => finish(err));

		return new RealmReadableStream<Uint8Array>(
			{
				start(controller) {
					controllerRef = controller;
					readPort.onmessage = (ev) => {
						if (done) return;
						const msg = ev.data as WebTransportStreamMessage | null;
						if (!msg || typeof msg !== "object") return;
						if (msg.type === "chunk") {
							try {
								const chunk = toRealmBytes(msg.data);
								outstandingCredit = Math_max(
									0,
									outstandingCredit - chunk.byteLength,
								);
								controller.enqueue(chunk);
							} catch {
								finish();
							}
						} else if (msg.type === "eof") {
							finish();
						} else if (msg.type === "reset") {
							finish(
								makeWtError(
									msg.reason || "WebTransport stream reset",
									"stream",
									msg.code,
								),
							);
						}
					};
					if (NativeMessagePort_start) {
						Reflect_apply(NativeMessagePort_start, readPort, []);
					}
					topUpCredit();
				},
				pull() {
					if (done) return;
					if (outstandingCredit <= STREAM_READ_CREDIT_BYTES / 2) {
						topUpCredit();
					}
				},
				cancel(reason) {
					if (done) return;
					const code = extractStreamErrorCode(reason);
					postPort(readPort, {
						type: "stopSending",
						code,
						reason: errorMessage(reason),
					} satisfies WebTransportStreamMessage);
					finish();
				},
			},
			new RealmByteLengthQueuingStrategy({
				highWaterMark: STREAM_READ_CREDIT_BYTES,
			}),
		);
	};

	const createWritableFromPort = (
		writePort: MessagePort,
		onTrack: (teardown: (err: Error) => void) => () => void,
	): WritableStream<Uint8Array> => {
		let controllerRef: WritableStreamDefaultController | null = null;
		let done = false;
		let inflightBytes = 0;
		let drainWaiters: Array<() => void> = [];
		let untrack: (() => void) | null = null;

		const wakeWaiters = () => {
			const list = drainWaiters;
			drainWaiters = [];
			for (let i = 0; i < list.length; i++) list[i]();
		};

		const finish = (err?: Error) => {
			if (done) return;
			done = true;
			untrack?.();
			untrack = null;
			writePort.onmessage = null;
			closePortSafe(writePort);
			wakeWaiters();
			if (err && controllerRef) {
				try {
					controllerRef.error(err);
				} catch {
					// ignore
				}
			}
		};
		untrack = onTrack((err) => finish(err));

		return new RealmWritableStream<Uint8Array>({
			start(controller) {
				controllerRef = controller;
				writePort.onmessage = (ev) => {
					if (done) return;
					const msg = ev.data as WebTransportStreamMessage | null;
					if (!msg || typeof msg !== "object") return;
					if (msg.type === "ack") {
						inflightBytes = Math_max(0, inflightBytes - msg.bytes);
						if (inflightBytes < STREAM_WRITE_HWM_BYTES) {
							wakeWaiters();
						}
					} else if (msg.type === "stopSending" || msg.type === "reset") {
						finish(
							makeWtError(
								msg.reason || "WebTransport stream aborted by peer",
								"stream",
								msg.code,
							),
						);
					}
				};
				if (NativeMessagePort_start) {
					Reflect_apply(NativeMessagePort_start, writePort, []);
				}
			},
			async write(chunk) {
				if (done) throw makeWtError("WebTransport stream is closed", "stream");
				const bytes = toBytes(chunk);
				if (bytes.byteLength === 0) return;
				while (!done && inflightBytes >= STREAM_WRITE_HWM_BYTES) {
					// eslint-disable-next-line no-await-in-loop -- wait for stream backpressure acks
					await new RealmPromise<void>((resolve) => {
						drainWaiters[drainWaiters.length] = resolve;
					});
				}
				if (done) throw makeWtError("WebTransport stream is closed", "stream");
				inflightBytes += bytes.byteLength;
				const { data, transfer } = transferableCopy(bytes);
				postPort(
					writePort,
					{ type: "chunk", data } satisfies WebTransportStreamMessage,
					transfer,
				);
			},
			close() {
				if (done) return;
				postPort(writePort, {
					type: "eof",
				} satisfies WebTransportStreamMessage);
				finish();
			},
			abort(reason) {
				if (done) return;
				const code = extractStreamErrorCode(reason);
				postPort(writePort, {
					type: "reset",
					code,
					reason: errorMessage(reason),
				} satisfies WebTransportStreamMessage);
				finish();
			},
		});
	};

	const map = client.box.webtransportmap;
	const activeSessions = new _Set<() => void>();

	if ("window" in self) {
		new client.native.EventTarget(self).addEventListener(
			"pagehide",
			(event: PageTransitionEvent) => {
				if (!event.isTrusted || event.persisted) return;
				const closers = Array_from(activeSessions);
				activeSessions.clear();
				for (let i = 0; i < closers.length; i++) {
					closers[i]();
				}
			},
		);
	}

	const assertWt = (receiver: unknown): FakeWebTransportState => {
		const state = map.get(receiver as object);
		if (!state) {
			throw client.errors.illegalInvocation();
		}
		return state;
	};

	// Intercept `new WebTransport(url, options)` via RawProxy on the constructor
	client.RawProxy(
		self as unknown as Record<string, unknown>,
		"WebTransport",
		{
			construct(ctx) {
				if (ctx.args.length < 1) {
					throw client.errors.arity({
						construct: "WebTransport",
						required: 1,
						present: 0,
					});
				}
				const urlStr = idlUSVString(ctx.args[0]);
				const opts =
					ctx.args[1] !== undefined
						? idlDictionary(ctx.args[1], "WebTransportOptions")
						: {};
				const parsed = parseWebTransportUrl(urlStr);
				const certHashes = parseCertificateHashes(opts.serverCertificateHashes);
				const allowPooling = !!opts.allowPooling;
				const requireUnreliable = !!opts.requireUnreliable;
				const congestionRaw =
					opts.congestionControl === undefined
						? "default"
						: idlUSVString(opts.congestionControl);
				if (
					congestionRaw !== "default" &&
					congestionRaw !== "throughput" &&
					congestionRaw !== "low-latency"
				) {
					throw new RealmTypeError(
						`Failed to construct 'WebTransport': invalid congestionControl '${congestionRaw}'`,
					);
				}
				if (allowPooling && certHashes && certHashes.length > 0) {
					throw new RealmDOMException(
						"allowPooling cannot be true when serverCertificateHashes is non-empty",
						"NotSupportedError",
					);
				}

				const fake = {};
				Object_setPrototypeOf(fake, WebTransport_prototype);

				let resolveReady!: () => void;
				let rejectReady!: (err: unknown) => void;
				let resolveClosed!: (info: {
					closeCode: number;
					reason: string;
				}) => void;
				let rejectClosed!: (err: unknown) => void;

				const ready = new RealmPromise<void>((res, rej) => {
					resolveReady = res;
					rejectReady = rej;
				});
				const closed = new RealmPromise<{
					closeCode: number;
					reason: string;
				}>((res, rej) => {
					resolveClosed = res;
					rejectClosed = rej;
				});
				const draining = new RealmPromise<void>(() => {});
				// Prevent noisy unhandled rejections if caller observes only one of ready/closed
				Promise_then(ready, undefined, () => {});
				Promise_then(closed, undefined, () => {});

				let sessionPort: MessagePort | null = null;
				let isReady = false;
				let isClosed = false;
				let maxDatagramSize = 0;
				let incomingMaxAge: number | null = null;
				let outgoingMaxAge: number | null = null;
				let incomingHighWaterMark = DEFAULT_DATAGRAM_HWM;
				let outgoingHighWaterMark = DEFAULT_DATAGRAM_HWM;
				let nextStreamId = 1;

				const streamTeardowns = new _Set<(err: Error) => void>();
				const trackStream = (teardown: (err: Error) => void) => {
					streamTeardowns.add(teardown);
					return () => {
						streamTeardowns.delete(teardown);
					};
				};
				const pendingOpens = new _Map<
					number,
					{ resolve: () => void; reject: (err: Error) => void }
				>();

				// Bounded incoming datagram buffer (drop oldest on overflow per W3C WebTransport spec).
				// Indexed directly without calling Array.prototype.{push,shift}.
				let dgramQueue: Uint8Array[] = [];
				let dgramHead = 0;
				let dgramController: ReadableStreamDefaultController<Uint8Array> | null =
					null;
				let dgramWant = 0;
				const enqueueDgram = (bytes: Uint8Array) => {
					const active = dgramQueue.length - dgramHead;
					if (active >= incomingHighWaterMark) {
						dgramHead++;
					}
					dgramQueue[dgramQueue.length] = bytes;
					if (dgramHead > 64 && dgramHead * 2 >= dgramQueue.length) {
						const compacted: Uint8Array[] = [];
						for (let i = dgramHead; i < dgramQueue.length; i++) {
							compacted[compacted.length] = dgramQueue[i];
						}
						dgramQueue = compacted;
						dgramHead = 0;
					}
				};
				const flushDatagrams = () => {
					while (
						dgramController &&
						dgramWant > 0 &&
						dgramHead < dgramQueue.length
					) {
						const next = dgramQueue[dgramHead++];
						dgramWant--;
						try {
							dgramController.enqueue(next);
						} catch {
							dgramWant = 0;
							break;
						}
					}
					if (dgramHead > 0 && dgramHead === dgramQueue.length) {
						dgramQueue = [];
						dgramHead = 0;
					}
				};
				const dgramReadable = new RealmReadableStream<Uint8Array>({
					start(controller) {
						dgramController = controller;
					},
					pull() {
						dgramWant++;
						flushDatagrams();
					},
					cancel() {
						dgramQueue = [];
						dgramHead = 0;
						dgramWant = 0;
						dgramController = null;
					},
				});

				const createDatagramWritable = () =>
					new RealmWritableStream<Uint8Array>({
						write(chunk) {
							if (isClosed || !sessionPort) {
								throw makeWtError("WebTransport session is closed");
							}
							const bytes = toBytes(chunk);
							if (maxDatagramSize <= 0 || bytes.byteLength > maxDatagramSize) {
								return;
							}
							const { data, transfer } = transferableCopy(bytes);
							postPort(
								sessionPort,
								{ type: "datagram", data } satisfies WebTransportSessionMessage,
								transfer,
							);
						},
					});
				const dgramWritable = createDatagramWritable();
				const datagrams: Record<string, unknown> = {
					readable: dgramReadable,
					writable: dgramWritable,
					createWritable: createDatagramWritable,
				};
				Object_defineProperty(datagrams, "maxDatagramSize", {
					get: () => maxDatagramSize,
					enumerable: true,
					configurable: true,
				});
				Object_defineProperty(datagrams, "incomingMaxAge", {
					get: () => incomingMaxAge,
					set: (v: number | null) => {
						incomingMaxAge = v === null ? null : Number(v);
					},
					enumerable: true,
					configurable: true,
				});
				Object_defineProperty(datagrams, "outgoingMaxAge", {
					get: () => outgoingMaxAge,
					set: (v: number | null) => {
						outgoingMaxAge = v === null ? null : Number(v);
					},
					enumerable: true,
					configurable: true,
				});
				Object_defineProperty(datagrams, "incomingHighWaterMark", {
					get: () => incomingHighWaterMark,
					set: (v: number) => {
						incomingHighWaterMark = Math_max(1, Number(v) || 1);
					},
					enumerable: true,
					configurable: true,
				});
				Object_defineProperty(datagrams, "outgoingHighWaterMark", {
					get: () => outgoingHighWaterMark,
					set: (v: number) => {
						outgoingHighWaterMark = Math_max(1, Number(v) || 1);
					},
					enumerable: true,
					configurable: true,
				});

				let bidiController: ReadableStreamDefaultController<unknown> | null =
					null;
				let uniController: ReadableStreamDefaultController<
					ReadableStream<Uint8Array>
				> | null = null;
				const incomingBidirectionalStreams = new RealmReadableStream<unknown>({
					start(controller) {
						bidiController = controller;
					},
				});
				const incomingUnidirectionalStreams = new RealmReadableStream<
					ReadableStream<Uint8Array>
				>({
					start(controller) {
						uniController = controller;
					},
				});

				let untrackActive: (() => void) | null = null;
				const finalize = (
					closeCode: number,
					reason: string,
					isError: boolean,
				) => {
					if (isClosed) return;
					isClosed = true;
					untrackActive?.();
					untrackActive = null;
					const err = makeWtError(
						reason || "WebTransport session closed",
						"session",
					);
					if (sessionPort) {
						sessionPort.onmessage = null;
						closePortSafe(sessionPort);
						sessionPort = null;
					}
					pendingOpens.forEach((pending) => {
						pending.reject(err);
					});
					pendingOpens.clear();
					const teardowns = Array_from(streamTeardowns);
					streamTeardowns.clear();
					for (let i = 0; i < teardowns.length; i++) {
						teardowns[i](err);
					}
					dgramQueue = [];
					dgramHead = 0;
					try {
						if (isError) dgramController?.error(err);
						else dgramController?.close();
					} catch {
						// ignore
					}
					try {
						if (isError) bidiController?.error(err);
						else bidiController?.close();
					} catch {
						// ignore
					}
					try {
						if (isError) uniController?.error(err);
						else uniController?.close();
					} catch {
						// ignore
					}
					if (!isReady) {
						rejectReady(err);
						rejectClosed(err);
					} else if (isError) {
						rejectClosed(err);
					} else {
						resolveClosed({ closeCode, reason });
					}
				};

				const state: FakeWebTransportState = {
					url: parsed.href,
					ready,
					closed,
					draining,
					reliability: "pending",
					congestionControl: congestionRaw,
					protocol: "",
					datagrams,
					incomingBidirectionalStreams,
					incomingUnidirectionalStreams,
					getStats: () =>
						RealmPromise.resolve({
							bytesSent: 0,
							packetsSent: 0,
							bytesLost: 0,
							packetsLost: 0,
							bytesReceived: 0,
							packetsReceived: 0,
							smoothedRtt: 0,
							rttVariation: 0,
							minRtt: 0,
							datagrams: {
								droppedIncoming: 0,
								expiredIncoming: 0,
								expiredOutgoing: 0,
								lostOutgoing: 0,
							},
						}),
					createBidirectionalStream: async (options) => {
						await ready;
						if (isClosed || !sessionPort) {
							throw makeWtError("WebTransport session is closed");
						}
						const id = nextStreamId++;
						const readCh = new NativeMessageChannel();
						const writeCh = new NativeMessageChannel();
						const readable = createReadableFromPort(readCh.port1, trackStream);
						const writable = createWritableFromPort(writeCh.port1, trackStream);
						const opened = new RealmPromise<void>((res, rej) => {
							pendingOpens.set(id, { resolve: res, reject: rej });
						});
						postPort(
							sessionPort,
							{
								type: "openBidi",
								id,
								sendOrder: options?.sendOrder,
								readPort: readCh.port2,
								writePort: writeCh.port2,
							} satisfies WebTransportSessionMessage,
							[readCh.port2, writeCh.port2],
						);
						try {
							await opened;
						} catch (err) {
							void readable.cancel(err).catch(() => {});
							void writable.abort(err).catch(() => {});
							closePortSafe(readCh.port1);
							closePortSafe(writeCh.port1);
							throw err;
						}
						return { readable, writable };
					},
					createUnidirectionalStream: async (options) => {
						await ready;
						if (isClosed || !sessionPort) {
							throw makeWtError("WebTransport session is closed");
						}
						const id = nextStreamId++;
						const writeCh = new NativeMessageChannel();
						const writable = createWritableFromPort(writeCh.port1, trackStream);
						const opened = new RealmPromise<void>((res, rej) => {
							pendingOpens.set(id, { resolve: res, reject: rej });
						});
						postPort(
							sessionPort,
							{
								type: "openUni",
								id,
								sendOrder: options?.sendOrder,
								writePort: writeCh.port2,
							} satisfies WebTransportSessionMessage,
							[writeCh.port2],
						);
						try {
							await opened;
						} catch (err) {
							void writable.abort(err).catch(() => {});
							closePortSafe(writeCh.port1);
							throw err;
						}
						return writable;
					},
					close: (info) => {
						if (isClosed) return;
						const closeCode = (info?.closeCode ?? 0) >>> 0;
						const reason = clampCloseReason(String(info?.reason ?? ""));
						if (sessionPort) {
							postPort(sessionPort, {
								type: "close",
								closeCode,
								reason,
							} satisfies WebTransportSessionMessage);
						}
						finalize(closeCode, reason, false);
					},
				};

				map.set(fake, state);
				const closeOnUnload = () => state.close({ closeCode: 0, reason: "" });
				activeSessions.add(closeOnUnload);
				untrackActive = () => {
					activeSessions.delete(closeOnUnload);
				};

				// Fail closed: ALWAYS route through the controller's RemoteTransport.
				const transport = client.init.transport as
					| Partial<RemoteTransport>
					| null
					| undefined;
				if (!transport || typeof transport.openWebTransport !== "function") {
					realmQueueMicrotask(() => {
						finalize(
							0,
							"WebTransport proxying is unavailable on this transport",
							true,
						);
					});
					return ctx.return(fake);
				}

				const origin = client.siteOrigin ?? "null";
				Promise_then(
					transport.openWebTransport({
						url: parsed.href,
						serverCertificateHashes: certHashes,
						allowPooling,
						congestionControl: congestionRaw,
						requireUnreliable,
						origin,
					}),
					({ result, port }) => {
						if (isClosed) {
							if (result.result === "success") {
								postPort(port, {
									type: "close",
									closeCode: 0,
									reason: "",
								} satisfies WebTransportSessionMessage);
							}
							closePortSafe(port);
							return;
						}
						if (result.result !== "success") {
							closePortSafe(port);
							finalize(0, result.error, true);
							return;
						}
						sessionPort = port;
						maxDatagramSize = result.maxDatagramSize;
						state.reliability = result.reliability ?? "supports-unreliable";
						isReady = true;

						port.onmessage = (ev) => {
							if (isClosed) return;
							const msg = ev.data as WebTransportSessionMessage | null;
							if (!msg || typeof msg !== "object") return;
							if (msg.type === "datagram") {
								const bytes = toRealmBytes(msg.data);
								enqueueDgram(bytes);
								flushDatagrams();
							} else if (msg.type === "streamOpened") {
								const p = pendingOpens.get(msg.id);
								if (p) {
									pendingOpens.delete(msg.id);
									p.resolve();
								}
							} else if (msg.type === "streamError") {
								const p = pendingOpens.get(msg.id);
								if (p) {
									pendingOpens.delete(msg.id);
									p.reject(makeWtError(msg.message, "stream"));
								}
							} else if (msg.type === "incomingBidi") {
								const readable = createReadableFromPort(
									msg.readPort,
									trackStream,
								);
								const writable = createWritableFromPort(
									msg.writePort,
									trackStream,
								);
								try {
									bidiController?.enqueue({ readable, writable });
								} catch {
									void readable.cancel().catch(() => {});
									void writable.abort().catch(() => {});
								}
							} else if (msg.type === "incomingUni") {
								const readable = createReadableFromPort(
									msg.readPort,
									trackStream,
								);
								try {
									uniController?.enqueue(readable);
								} catch {
									void readable.cancel().catch(() => {});
								}
							} else if (msg.type === "close") {
								finalize(msg.closeCode ?? 0, msg.reason ?? "", !!msg.isError);
							}
						};
						if (NativeMessagePort_start) {
							Reflect_apply(NativeMessagePort_start, port, []);
						}
						resolveReady();
					},
					(err: unknown) => {
						finalize(0, errorMessage(err), true);
					},
				);

				return ctx.return(fake);
			},
		},
		"WebTransport",
	);

	// Prototype getters
	const getters: Array<keyof FakeWebTransportState> = [
		"ready",
		"closed",
		"draining",
		"reliability",
		"congestionControl",
		"protocol",
		"datagrams",
		"incomingBidirectionalStreams",
		"incomingUnidirectionalStreams",
	];
	for (let i = 0; i < getters.length; i++) {
		const prop = getters[i];
		if (!(prop in WebTransport_prototype)) continue;
		client.RawTrap(
			WebTransport_prototype,
			prop,
			{
				get(ctx) {
					// eslint-disable-next-line scramjet-core/no-poisoned-ctx-value
					return assertWt(ctx.this)[prop];
				},
			},
			`WebTransport.prototype.${prop}`,
		);
	}

	if ("supportsReliableOnly" in WebTransportCtor) {
		client.RawTrap(
			WebTransportCtor,
			"supportsReliableOnly",
			{
				get() {
					return false;
				},
			},
			"WebTransport.supportsReliableOnly",
		);
	}

	if ("getStats" in WebTransport_prototype) {
		client.RawProxy(
			WebTransport_prototype,
			"getStats",
			{
				apply(ctx) {
					// eslint-disable-next-line scramjet-core/no-poisoned-ctx-value
					return ctx.return(assertWt(ctx.this).getStats());
				},
			},
			"WebTransport.prototype.getStats",
		);
	}

	// Prototype methods
	if ("createBidirectionalStream" in WebTransport_prototype) {
		client.RawProxy(
			WebTransport_prototype,
			"createBidirectionalStream",
			{
				apply(ctx) {
					// eslint-disable-next-line scramjet-core/no-poisoned-ctx-value
					const state = assertWt(ctx.this);
					const opts =
						ctx.args[0] !== undefined
							? idlDictionary(ctx.args[0], "WebTransportSendStreamOptions")
							: undefined;
					return ctx.return(
						state.createBidirectionalStream(
							opts?.sendOrder !== undefined
								? { sendOrder: Number(opts.sendOrder) }
								: undefined,
						),
					);
				},
			},
			"WebTransport.prototype.createBidirectionalStream",
		);
	}

	if ("createUnidirectionalStream" in WebTransport_prototype) {
		client.RawProxy(
			WebTransport_prototype,
			"createUnidirectionalStream",
			{
				apply(ctx) {
					// eslint-disable-next-line scramjet-core/no-poisoned-ctx-value
					const state = assertWt(ctx.this);
					const opts =
						ctx.args[0] !== undefined
							? idlDictionary(ctx.args[0], "WebTransportSendStreamOptions")
							: undefined;
					return ctx.return(
						state.createUnidirectionalStream(
							opts?.sendOrder !== undefined
								? { sendOrder: Number(opts.sendOrder) }
								: undefined,
						),
					);
				},
			},
			"WebTransport.prototype.createUnidirectionalStream",
		);
	}

	if ("close" in WebTransport_prototype) {
		client.RawProxy(
			WebTransport_prototype,
			"close",
			{
				apply(ctx) {
					// eslint-disable-next-line scramjet-core/no-poisoned-ctx-value
					const state = assertWt(ctx.this);
					const info =
						ctx.args[0] !== undefined
							? idlDictionary(ctx.args[0], "WebTransportCloseInfo")
							: undefined;
					state.close(
						info
							? {
									closeCode:
										info.closeCode !== undefined
											? Number(info.closeCode)
											: undefined,
									reason:
										info.reason !== undefined
											? idlUSVString(info.reason)
											: undefined,
								}
							: undefined,
					);
					return ctx.return(undefined);
				},
			},
			"WebTransport.prototype.close",
		);
	}
}
