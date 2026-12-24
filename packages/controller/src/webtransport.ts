/**
 * Controller-side WebTransport proxy bridge for `wisp-rust`.
 *
 * Supports:
 * 1. Primary (`wisp-wt`): native browser `WebTransport` to a `wisp-rust` WebTransport listener
 *    speaking `wisp-wire` `EXT_WEBTRANSPORT_PROXY` (`0x02`):
 *    - Control bidi stream: `[bodyLen:u32 LE][type:u8][payload:bodyLen-1]`
 *    - `INFO (0x01)` with `EXT_WEBTRANSPORT_PROXY (0x02)` caps `0x07` (`CERT_HASHES | UNI_STREAMS | OPENED_MAX_DATAGRAM`)
 *    - `WT_PROXY_OPEN (0x08)`, `WT_PROXY_OPENED (0x09)`, `WT_PROXY_CLOSE (0x0a)`
 *    - Datagrams: `[class=2][kind=0x01][sessionId:u32 LE][payload]`
 *    - Bidi substreams: `[priority:i32 LE][kind=0x02][sessionId:u32 LE]` + raw bytes
 *    - Uni substreams: bidi carrier with `[priority:i32 LE][kind=0x03][sessionId:u32 LE]`
 *    - Serialized opens per relay connection (since `WT_PROXY_OPENED` carries no request ID),
 *      timeout quarantine (a slow/blackholed target never kills unrelated pooled sessions),
 *      and early-stream parking in case server substreams race `WT_PROXY_OPENED`.
 * 2. Optional custom opener (`ControllerWebTransportConfig.open`), e.g. for embedders
 *    supplying a Wisp-WS UDP (`wisp_wt_wasm`) fallback or custom relay.
 *
 * Strictly fail-closed: if no relay is configured, or if a per-site proxy is requested by
 * `resolveProxy`, requests fail cleanly without ever making a direct browser connection.
 */

import type {
	WebTransportOpenRequest,
	WebTransportOpenResult,
	WebTransportSessionMessage,
	WebTransportStreamMessage,
} from "@mercuryworkshop/rpc";

const FRAME_INFO = 0x01;
const FRAME_READY = 0x02;
const FRAME_CLOSE = 0x03;
const FRAME_WT_PROXY_OPEN = 0x08;
const FRAME_WT_PROXY_OPENED = 0x09;
const FRAME_WT_PROXY_CLOSE = 0x0a;

const EXT_WEBTRANSPORT_PROXY = 0x02;
const WT_PROXY_CAP_CERT_HASHES = 1 << 0;
const WT_PROXY_CAP_UNI_STREAMS = 1 << 1;
const WT_PROXY_CAP_OPENED_MAX_DATAGRAM = 1 << 2;
const CLIENT_WT_PROXY_CAPS =
	WT_PROXY_CAP_CERT_HASHES |
	WT_PROXY_CAP_UNI_STREAMS |
	WT_PROXY_CAP_OPENED_MAX_DATAGRAM;

const MAX_WT_PROXY_CERT_HASHES = 16;
const DATAGRAM_CLASS_INTERACTIVE = 2;
const DATAGRAM_KIND_WT_PROXY = 0x01;
const STREAM_KIND_WT_PROXY_SUB = 0x02;
const STREAM_KIND_WT_PROXY_UNI = 0x03;

const CONTROL_SEND_ORDER = 0x7fffffff;
const MAX_CONTROL_FRAME_BYTES = 64 * 1024;
const DATAGRAM_HEADER_BYTES = 6;
const SUBSTREAM_HEADER_BYTES = 9;

const DEFAULT_RELAY_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_OPEN_TIMEOUT_MS = 12_000;
const EARLY_PARK_TTL_MS = 500;
const MAX_PARKED_ITEMS_PER_SESSION = 32;
const MAX_DATAGRAM_BACKLOG = 256;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface WebTransportBidiPair {
	readable: ReadableStream<Uint8Array>;
	writable: WritableStream<Uint8Array>;
}

export interface WebTransportProxySession {
	readonly maxDatagramSize: number;
	readonly reliability?: "reliable-only" | "supports-unreliable";
	sendDatagram(data: Uint8Array): Promise<void>;
	createBidi(sendOrder?: number): Promise<WebTransportBidiPair>;
	createUni(sendOrder?: number): Promise<WritableStream<Uint8Array>>;
	close(code: number, reason: string): void;
}

export interface WebTransportSessionCallbacks {
	onDatagram(data: Uint8Array): void;
	onIncomingBidi(stream: WebTransportBidiPair): void;
	onIncomingUni(stream: ReadableStream<Uint8Array>): void;
	onClosed(code: number, reason: string, isError: boolean): void;
}

export interface ControllerWebTransportConfig {
	/** Wisp-Rust WebTransport endpoint (`https://.../wisp-wt/` or `wts://.../`) */
	wispWtUrl?: string | null;
	/** Optional SHA-256 certificate hashes for connecting to a self-signed wisp-rust relay */
	relayCertificateHashes?: Uint8Array[];
	/** Connect timeout per WT_PROXY_OPEN in ms (default 12000) */
	openTimeoutMs?: number;
	/** Optional custom backend (e.g. Wisp v2 UDP / wisp_wt_wasm fallback) */
	open?: (
		req: Omit<WebTransportOpenRequest, "port">,
		callbacks: WebTransportSessionCallbacks,
	) => Promise<WebTransportProxySession>;
}

function normalizeWtRelayUrl(raw: string): string {
	const trimmed = raw.trim();
	const httpsUrl = trimmed.startsWith("wts://")
		? `https://${trimmed.slice("wts://".length)}`
		: trimmed;
	return httpsUrl.endsWith("/") ? httpsUrl : `${httpsUrl}/`;
}

function encodeFrame(frameType: number, payload: Uint8Array): Uint8Array {
	const out = new Uint8Array(5 + payload.byteLength);
	const view = new DataView(out.buffer);
	view.setUint32(0, 1 + payload.byteLength, true);
	out[4] = frameType;
	out.set(payload, 5);
	return out;
}

function encodeClientInfoFrame(): Uint8Array {
	const payload = new Uint8Array(9);
	const view = new DataView(payload.buffer);
	payload[0] = EXT_WEBTRANSPORT_PROXY;
	view.setUint32(1, 4, true);
	view.setUint32(5, CLIENT_WT_PROXY_CAPS, true);
	return encodeFrame(FRAME_INFO, payload);
}

function parseExtensions(payload: Uint8Array): Map<number, Uint8Array> {
	const exts = new Map<number, Uint8Array>();
	const view = new DataView(
		payload.buffer,
		payload.byteOffset,
		payload.byteLength,
	);
	let offset = 0;
	while (offset + 5 <= payload.byteLength) {
		const id = payload[offset]!;
		const len = view.getUint32(offset + 1, true);
		const end = offset + 5 + len;
		if (end > payload.byteLength) break;
		exts.set(id, payload.subarray(offset + 5, end));
		offset = end;
	}
	return exts;
}

/** Truncates a string to at most `maxBytes` of valid UTF-8 (never splitting a multi-byte sequence). */
function truncateUtf8Bytes(input: string, maxBytes: number): Uint8Array {
	const encoded = textEncoder.encode(input);
	if (encoded.byteLength <= maxBytes) return encoded;
	let end = maxBytes;
	// Back off any UTF-8 continuation bytes (10xxxxxx) and the incomplete leading byte
	while (end > 0 && (encoded[end]! & 0xc0) === 0x80) {
		end--;
	}
	// If `end` lands on a multi-byte start byte whose sequence was cut off, drop that start byte too
	if (end > 0) {
		const b = encoded[end - 1]!;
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
		if (end - 1 + expectedLen > maxBytes) {
			end--;
		}
	}
	return encoded.subarray(0, end);
}

function encodeWtProxyOpenFrame(
	url: string,
	certHashes: Uint8Array[],
): Uint8Array {
	const urlBytes = textEncoder.encode(url);
	if (urlBytes.byteLength > 0xffff) {
		throw new RangeError("WebTransport URL exceeds 65535 bytes");
	}
	if (certHashes.length > MAX_WT_PROXY_CERT_HASHES) {
		throw new RangeError(
			`Too many serverCertificateHashes entries (max ${MAX_WT_PROXY_CERT_HASHES})`,
		);
	}
	const hashTailLen = certHashes.length > 0 ? 1 + certHashes.length * 33 : 0;
	const payloadLen = 2 + urlBytes.byteLength + hashTailLen;
	// wisp-rust caps the full control frame body ([type:1][payload]) at MAX_CONTROL_FRAME_BYTES (65536)
	if (1 + payloadLen > MAX_CONTROL_FRAME_BYTES) {
		throw new RangeError(
			`WT_PROXY_OPEN frame exceeds maximum control frame size (${MAX_CONTROL_FRAME_BYTES} bytes)`,
		);
	}
	const payload = new Uint8Array(payloadLen);
	const view = new DataView(payload.buffer);
	view.setUint16(0, urlBytes.byteLength, true);
	payload.set(urlBytes, 2);
	if (certHashes.length > 0) {
		let offset = 2 + urlBytes.byteLength;
		payload[offset++] = certHashes.length;
		for (const hash of certHashes) {
			payload[offset++] = 32;
			payload.set(hash, offset);
			offset += 32;
		}
	}
	return encodeFrame(FRAME_WT_PROXY_OPEN, payload);
}

function encodeWtProxyCloseFrame(
	sessionId: number,
	code: number,
	reason: string,
): Uint8Array {
	const reasonBytes = truncateUtf8Bytes(reason, 1024);
	const payload = new Uint8Array(10 + reasonBytes.byteLength);
	const view = new DataView(payload.buffer);
	view.setUint32(0, sessionId >>> 0, true);
	view.setUint32(4, code >>> 0, true);
	view.setUint16(8, reasonBytes.byteLength, true);
	payload.set(reasonBytes, 10);
	return encodeFrame(FRAME_WT_PROXY_CLOSE, payload);
}

function encodeSubstreamHeader(
	kind: number,
	sessionId: number,
	priority: number,
): Uint8Array {
	const header = new Uint8Array(SUBSTREAM_HEADER_BYTES);
	const view = new DataView(header.buffer);
	view.setInt32(0, priority | 0, true);
	header[4] = kind;
	view.setUint32(5, sessionId >>> 0, true);
	return header;
}

function encodeWtProxyDatagram(
	sessionId: number,
	payload: Uint8Array,
): Uint8Array {
	const out = new Uint8Array(DATAGRAM_HEADER_BYTES + payload.byteLength);
	const view = new DataView(out.buffer);
	out[0] = DATAGRAM_CLASS_INTERACTIVE;
	out[1] = DATAGRAM_KIND_WT_PROXY;
	view.setUint32(2, sessionId >>> 0, true);
	out.set(payload, DATAGRAM_HEADER_BYTES);
	return out;
}

function parseWtProxyClosePayload(
	payload: Uint8Array,
): { sessionId: number; code: number; reason: string } | null {
	if (payload.byteLength < 10) return null;
	const view = new DataView(
		payload.buffer,
		payload.byteOffset,
		payload.byteLength,
	);
	const sessionId = view.getUint32(0, true);
	const code = view.getUint32(4, true);
	const reasonLen = view.getUint16(8, true);
	if (10 + reasonLen > payload.byteLength) return null;
	const reason = textDecoder.decode(payload.subarray(10, 10 + reasonLen));
	return { sessionId, code, reason };
}

class FrameAccumulator {
	#buf = new Uint8Array(0);

	push(chunk: Uint8Array): void {
		if (chunk.byteLength === 0) return;
		if (this.#buf.byteLength === 0) {
			this.#buf = chunk.slice();
			return;
		}
		const merged = new Uint8Array(this.#buf.byteLength + chunk.byteLength);
		merged.set(this.#buf, 0);
		merged.set(chunk, this.#buf.byteLength);
		this.#buf = merged;
	}

	next(): { frameType: number; payload: Uint8Array } | null {
		if (this.#buf.byteLength < 4) return null;
		const view = new DataView(
			this.#buf.buffer,
			this.#buf.byteOffset,
			this.#buf.byteLength,
		);
		const bodyLen = view.getUint32(0, true);
		if (bodyLen === 0 || bodyLen > MAX_CONTROL_FRAME_BYTES) {
			throw new Error(`Invalid wisp-wt control frame length ${bodyLen}`);
		}
		if (this.#buf.byteLength < 4 + bodyLen) return null;
		const frameType = this.#buf[4]!;
		const payload = this.#buf.slice(5, 4 + bodyLen);
		this.#buf = this.#buf.slice(4 + bodyLen);
		return { frameType, payload };
	}
}

async function readExactHeader(
	readable: ReadableStream<Uint8Array>,
	byteCount: number,
): Promise<{ header: Uint8Array; rest: ReadableStream<Uint8Array> } | null> {
	const reader = readable.getReader();
	const collected = new Uint8Array(byteCount);
	let filled = 0;
	let leftover: Uint8Array | null = null;

	try {
		while (filled < byteCount) {
			const { value, done } = await reader.read();
			if (done) {
				reader.releaseLock();
				return null;
			}
			const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
			const need = byteCount - filled;
			if (chunk.byteLength <= need) {
				collected.set(chunk, filled);
				filled += chunk.byteLength;
			} else {
				collected.set(chunk.subarray(0, need), filled);
				filled = byteCount;
				leftover = chunk.slice(need);
			}
		}
	} catch (err) {
		reader.releaseLock();
		throw err;
	}

	const rest = new ReadableStream<Uint8Array>({
		start(controller) {
			if (leftover && leftover.byteLength > 0) {
				controller.enqueue(leftover);
				leftover = null;
			}
		},
		async pull(controller) {
			try {
				const { value, done } = await reader.read();
				if (done) {
					controller.close();
					reader.releaseLock();
					return;
				}
				controller.enqueue(
					value instanceof Uint8Array ? value : new Uint8Array(value),
				);
			} catch (err) {
				reader.releaseLock();
				controller.error(err);
			}
		},
		async cancel(reason) {
			try {
				await reader.cancel(reason);
			} finally {
				reader.releaseLock();
			}
		},
	});

	return { header: collected, rest };
}

class RelayRetiredError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RelayRetiredError";
	}
}

class RelayClosedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RelayClosedError";
	}
}

function makeStreamAbortError(code: number, reason: string): Error {
	const WebTransportErrorCtor = (
		globalThis as { WebTransportError?: new (msg: string, opts?: any) => Error }
	).WebTransportError;
	if (typeof WebTransportErrorCtor === "function") {
		try {
			return new WebTransportErrorCtor(
				reason || "WebTransport stream aborted",
				{
					source: "stream",
					streamErrorCode: code >>> 0,
				},
			);
		} catch {
			// fall through
		}
	}
	const err = new Error(reason || "WebTransport stream aborted") as Error & {
		streamErrorCode?: number;
	};
	err.streamErrorCode = code >>> 0;
	return err;
}

type PendingOpen = {
	timedOut: boolean;
	callbacks: WebTransportSessionCallbacks;
	resolve: (info: { sessionId: number; maxDatagramSize: number }) => void;
	reject: (err: Error) => void;
};

type ParkedEvent =
	| { kind: "datagram"; data: Uint8Array }
	| { kind: "bidi"; stream: WebTransportBidiPair }
	| { kind: "uni"; stream: ReadableStream<Uint8Array> }
	| { kind: "close"; code: number; reason: string };

/**
 * Single pooled native WebTransport connection to a `wisp-rust` WebTransport relay.
 */
class WispWtRelayConnection {
	readonly #relayUrl: string;
	readonly #relayCertHashes: Uint8Array[] | undefined;
	readonly #onDead: () => void;
	#wt: any = null;
	#controlWriter: WritableStreamDefaultWriter<Uint8Array> | null = null;
	#dgramWriter: WritableStreamDefaultWriter<Uint8Array> | null = null;
	#serverCaps = 0;
	#readyPromise: Promise<void> | null = null;
	#closed = false;
	#quarantined = false;
	#idleTimer: ReturnType<typeof setTimeout> | null = null;

	// Serialized open queue (WT_PROXY_OPENED carries no request ID)
	#openChain: Promise<void> = Promise.resolve();
	#activeOpen: PendingOpen | null = null;

	readonly #sessions = new Map<number, WebTransportSessionCallbacks>();
	readonly #parked = new Map<
		number,
		{ items: ParkedEvent[]; timer: ReturnType<typeof setTimeout> }
	>();

	constructor(
		relayUrl: string,
		onDead: () => void,
		relayCertHashes?: Uint8Array[],
	) {
		this.#relayUrl = relayUrl;
		this.#onDead = onDead;
		this.#relayCertHashes = relayCertHashes;
	}

	get closed(): boolean {
		return this.#closed;
	}

	get usableForNewOpens(): boolean {
		return !this.#closed && !this.#quarantined;
	}

	#ensureReady(handshakeTimeoutMs: number): Promise<void> {
		if (this.#closed)
			return Promise.reject(new RelayClosedError("wisp-wt relay closed"));
		if (this.#readyPromise) return this.#readyPromise;
		this.#readyPromise = this.#connect(handshakeTimeoutMs);
		this.#readyPromise.catch(() => {
			this.#teardown("wisp-wt relay handshake failed");
		});
		return this.#readyPromise;
	}

	async #connect(handshakeTimeoutMs: number): Promise<void> {
		const NativeWT = (globalThis as { WebTransport?: any }).WebTransport;
		if (typeof NativeWT !== "function") {
			throw new Error("Browser WebTransport API is unavailable");
		}
		const wtOpts =
			this.#relayCertHashes && this.#relayCertHashes.length > 0
				? {
						serverCertificateHashes: this.#relayCertHashes.map((value) => ({
							algorithm: "sha-256",
							value,
						})),
					}
				: undefined;
		const wt = wtOpts
			? new NativeWT(this.#relayUrl, wtOpts)
			: new NativeWT(this.#relayUrl);
		this.#wt = wt;
		let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
		const handshakeTimeout = new Promise<never>((_, reject) => {
			handshakeTimer = setTimeout(() => {
				try {
					wt.close();
				} catch {
					// ignore
				}
				reject(
					new Error(
						`wisp-wt relay handshake timed out after ${handshakeTimeoutMs}ms`,
					),
				);
			}, handshakeTimeoutMs);
		});

		const acc = new FrameAccumulator();
		let reader: ReadableStreamDefaultReader<Uint8Array>;
		try {
			await Promise.race([wt.ready, handshakeTimeout]);
			if (this.#closed) {
				wt.close();
				throw new RelayClosedError("wisp-wt relay closed before ready");
			}

			// Open control bidi stream (first bidi stream per wisp-wt wire spec)
			const controlBidi = await Promise.race([
				wt.createBidirectionalStream({
					sendOrder: CONTROL_SEND_ORDER,
				}),
				handshakeTimeout,
			]);
			const controlWriter = controlBidi.writable.getWriter();
			this.#controlWriter = controlWriter;
			this.#dgramWriter = wt.datagrams.writable.getWriter();

			// Send client INFO advertising WEBTRANSPORT_PROXY caps 0x07
			await Promise.race([
				controlWriter.write(encodeClientInfoFrame()),
				handshakeTimeout,
			]);

			// Read server INFO + READY on control stream
			reader = controlBidi.readable.getReader();
			let sawInfo = false;
			let sawReady = false;
			while (!sawReady) {
				const { value, done } = await Promise.race([
					reader.read(),
					handshakeTimeout,
				]);
				if (done)
					throw new Error("wisp-wt control stream closed during handshake");
				acc.push(value instanceof Uint8Array ? value : new Uint8Array(value));
				let frame = acc.next();
				while (frame) {
					if (frame.frameType === FRAME_INFO) {
						const exts = parseExtensions(frame.payload);
						const wtExt = exts.get(EXT_WEBTRANSPORT_PROXY);
						if (!wtExt) {
							throw new Error(
								"wisp-rust server does not advertise WEBTRANSPORT_PROXY extension",
							);
						}
						if (wtExt.byteLength >= 4) {
							this.#serverCaps = new DataView(
								wtExt.buffer,
								wtExt.byteOffset,
								wtExt.byteLength,
							).getUint32(0, true);
						}
						sawInfo = true;
					} else if (frame.frameType === FRAME_READY) {
						if (!sawInfo) throw new Error("wisp-wt READY received before INFO");
						sawReady = true;
					} else if (frame.frameType === FRAME_CLOSE) {
						throw new Error(
							"wisp-wt server closed connection during handshake",
						);
					}
					frame = acc.next();
				}
			}
		} finally {
			if (handshakeTimer) clearTimeout(handshakeTimer);
		}

		// Start background pumps for control frames, datagrams, uni streams, and bidi streams
		void this.#pumpControl(reader, acc);
		void this.#pumpDatagrams(wt.datagrams.readable);
		void this.#pumpIncomingUni(wt.incomingUnidirectionalStreams);
		void this.#pumpIncomingBidi(wt.incomingBidirectionalStreams);
		void wt.closed.then(
			() => this.#teardown("wisp-wt relay connection closed"),
			(err: unknown) =>
				this.#teardown(
					err instanceof Error ? err.message : "wisp-wt relay error",
				),
		);
	}

	async #pumpControl(
		reader: ReadableStreamDefaultReader<Uint8Array>,
		acc: FrameAccumulator,
	): Promise<void> {
		try {
			while (!this.#closed) {
				const { value, done } = await reader.read();
				if (done) break;
				acc.push(value instanceof Uint8Array ? value : new Uint8Array(value));
				let frame = acc.next();
				while (frame) {
					this.#handleControlFrame(frame.frameType, frame.payload);
					frame = acc.next();
				}
			}
		} catch {
			// handled by teardown
		} finally {
			reader.releaseLock();
			this.#teardown("wisp-wt control stream ended");
		}
	}

	#handleControlFrame(frameType: number, payload: Uint8Array): void {
		if (frameType === FRAME_WT_PROXY_OPENED) {
			this.#handleOpenedPayload(payload);
		} else if (frameType === FRAME_WT_PROXY_CLOSE) {
			const parsed = parseWtProxyClosePayload(payload);
			if (!parsed) return;
			if (parsed.sessionId === 0) {
				// wisp-rust signals a failed WT_PROXY_OPEN via WT_PROXY_CLOSE(sessionId=0)
				const pending = this.#activeOpen;
				this.#activeOpen = null;
				if (pending && !pending.timedOut) {
					pending.reject(
						new Error(
							parsed.reason || "wisp-rust rejected upstream WebTransport open",
						),
					);
				}
				this.#scheduleIdleIfEmpty();
				return;
			}
			const cb = this.#sessions.get(parsed.sessionId);
			if (cb) {
				this.#sessions.delete(parsed.sessionId);
				this.#dropParked(parsed.sessionId);
				cb.onClosed(parsed.code, parsed.reason, false);
				this.#scheduleIdleIfEmpty();
			} else {
				// Server uni streams can race WT_PROXY_OPENED; park early close so
				// session registration replays it instead of stranding `wt.closed`.
				this.#parkEvent(parsed.sessionId, {
					kind: "close",
					code: parsed.code,
					reason: parsed.reason,
				});
			}
		} else if (frameType === FRAME_CLOSE) {
			this.#teardown("wisp-wt server closed relay");
		}
	}

	#handleOpenedPayload(payload: Uint8Array): void {
		const pending = this.#activeOpen;
		this.#activeOpen = null;
		if (payload.byteLength < 4) {
			pending?.reject(new Error("wisp-wt WT_PROXY_OPENED payload too short"));
			return;
		}
		const view = new DataView(
			payload.buffer,
			payload.byteOffset,
			payload.byteLength,
		);
		const sessionId = view.getUint32(0, true);
		const relayMaxDgram = Math.max(
			0,
			(this.#wt?.datagrams?.maxDatagramSize ?? 1200) - DATAGRAM_HEADER_BYTES,
		);
		const upstreamMaxDgram =
			payload.byteLength >= 8 ? view.getUint32(4, true) : relayMaxDgram;
		const maxDatagramSize = Math.min(relayMaxDgram, upstreamMaxDgram);

		if (sessionId === 0) {
			pending?.reject(
				new Error("wisp-rust rejected upstream WebTransport open"),
			);
			return;
		}

		// If caller timed out while this open was in flight, immediately close the late session
		if (!pending || pending.timedOut) {
			void this.closeSession(sessionId, 0, "open timed out");
			return;
		}

		// Register session synchronously before delivering any parked early events
		this.#sessions.set(sessionId, pending.callbacks);
		this.#flushParked(sessionId, pending.callbacks);
		pending.resolve({ sessionId, maxDatagramSize });
	}

	#parkEvent(sessionId: number, ev: ParkedEvent): void {
		let entry = this.#parked.get(sessionId);
		if (!entry) {
			const timer = setTimeout(() => {
				this.#dropParked(sessionId);
			}, EARLY_PARK_TTL_MS);
			entry = { items: [], timer };
			this.#parked.set(sessionId, entry);
		}
		// Always preserve a terminal close notification even if the datagram/stream
		// park buffer reached its cap.
		if (
			ev.kind === "close" ||
			entry.items.length < MAX_PARKED_ITEMS_PER_SESSION
		) {
			entry.items.push(ev);
		} else if (ev.kind === "bidi") {
			void ev.stream.readable.cancel().catch(() => {});
			void ev.stream.writable.abort().catch(() => {});
		} else if (ev.kind === "uni") {
			void ev.stream.cancel().catch(() => {});
		}
	}

	#flushParked(sessionId: number, cb: WebTransportSessionCallbacks): void {
		const entry = this.#parked.get(sessionId);
		if (!entry) return;
		clearTimeout(entry.timer);
		this.#parked.delete(sessionId);
		for (const item of entry.items) {
			if (item.kind === "datagram") cb.onDatagram(item.data);
			else if (item.kind === "bidi") cb.onIncomingBidi(item.stream);
			else if (item.kind === "uni") cb.onIncomingUni(item.stream);
			else if (item.kind === "close") {
				this.#sessions.delete(sessionId);
				cb.onClosed(item.code, item.reason, false);
				this.#scheduleIdleIfEmpty();
				break;
			}
		}
	}

	#dropParked(sessionId: number): void {
		const entry = this.#parked.get(sessionId);
		if (!entry) return;
		clearTimeout(entry.timer);
		this.#parked.delete(sessionId);
		for (const item of entry.items) {
			if (item.kind === "bidi") {
				void item.stream.readable.cancel().catch(() => {});
				void item.stream.writable.abort().catch(() => {});
			} else if (item.kind === "uni") {
				void item.stream.cancel().catch(() => {});
			}
		}
	}

	async #pumpDatagrams(readable: ReadableStream<Uint8Array>): Promise<void> {
		const reader = readable.getReader();
		try {
			while (!this.#closed) {
				const { value, done } = await reader.read();
				if (done) break;
				const bytes =
					value instanceof Uint8Array ? value : new Uint8Array(value);
				if (bytes.byteLength < DATAGRAM_HEADER_BYTES) continue;
				if (bytes[1] !== DATAGRAM_KIND_WT_PROXY) continue;
				const sessionId = new DataView(
					bytes.buffer,
					bytes.byteOffset,
					bytes.byteLength,
				).getUint32(2, true);
				const payload = bytes.slice(DATAGRAM_HEADER_BYTES);
				const cb = this.#sessions.get(sessionId);
				if (cb) cb.onDatagram(payload);
				else this.#parkEvent(sessionId, { kind: "datagram", data: payload });
			}
		} catch {
			// handled by teardown
		} finally {
			reader.releaseLock();
		}
	}

	async #pumpIncomingUni(
		incoming: ReadableStream<ReadableStream<Uint8Array>>,
	): Promise<void> {
		const reader = incoming.getReader();
		try {
			while (!this.#closed) {
				const { value: uniStream, done } = await reader.read();
				if (done) break;
				// wisp-rust sends WT_PROXY_OPENED / WT_PROXY_CLOSE control frames on server->client uni streams
				void this.#readServerUniControl(uniStream);
			}
		} catch {
			// handled by teardown
		} finally {
			reader.releaseLock();
		}
	}

	async #readServerUniControl(
		stream: ReadableStream<Uint8Array>,
	): Promise<void> {
		const reader = stream.getReader();
		const acc = new FrameAccumulator();
		try {
			while (!this.#closed) {
				const { value, done } = await reader.read();
				if (done) break;
				acc.push(value instanceof Uint8Array ? value : new Uint8Array(value));
				let frame = acc.next();
				while (frame) {
					this.#handleControlFrame(frame.frameType, frame.payload);
					frame = acc.next();
				}
			}
		} catch {
			// ignore single uni stream read errors
		} finally {
			reader.releaseLock();
		}
	}

	async #pumpIncomingBidi(
		incoming: ReadableStream<WebTransportBidiPair>,
	): Promise<void> {
		const reader = incoming.getReader();
		try {
			while (!this.#closed) {
				const { value: bidi, done } = await reader.read();
				if (done) break;
				void this.#dispatchIncomingBidi(bidi);
			}
		} catch {
			// handled by teardown
		} finally {
			reader.releaseLock();
		}
	}

	async #dispatchIncomingBidi(bidi: WebTransportBidiPair): Promise<void> {
		try {
			const parsed = await readExactHeader(
				bidi.readable,
				SUBSTREAM_HEADER_BYTES,
			);
			if (!parsed) {
				void bidi.writable.abort().catch(() => {});
				return;
			}
			const kind = parsed.header[4]!;
			const sessionId = new DataView(
				parsed.header.buffer,
				parsed.header.byteOffset,
				parsed.header.byteLength,
			).getUint32(5, true);
			const cb = this.#sessions.get(sessionId);
			if (kind === STREAM_KIND_WT_PROXY_SUB) {
				const stream: WebTransportBidiPair = {
					readable: parsed.rest,
					writable: bidi.writable,
				};
				if (cb) cb.onIncomingBidi(stream);
				else this.#parkEvent(sessionId, { kind: "bidi", stream });
			} else if (kind === STREAM_KIND_WT_PROXY_UNI) {
				// Uni streams are carried on a bidi stream; close our unused write half
				void bidi.writable.close().catch(() => {});
				if (cb) cb.onIncomingUni(parsed.rest);
				else this.#parkEvent(sessionId, { kind: "uni", stream: parsed.rest });
			} else {
				void parsed.rest.cancel().catch(() => {});
				void bidi.writable.abort().catch(() => {});
			}
		} catch {
			void bidi.writable.abort().catch(() => {});
		}
	}

	async openSession(
		url: string,
		certHashes: Uint8Array[],
		callbacks: WebTransportSessionCallbacks,
		openTimeoutMs: number,
	): Promise<WebTransportProxySession> {
		this.#cancelIdle();
		try {
			await this.#ensureReady(openTimeoutMs);
			if (
				certHashes.length > 0 &&
				(this.#serverCaps & WT_PROXY_CAP_CERT_HASHES) === 0
			) {
				throw new Error(
					"wisp-rust relay does not support serverCertificateHashes pinning",
				);
			}
		} catch (err) {
			this.#scheduleIdleIfEmpty();
			throw err;
		}

		// Serialize WT_PROXY_OPEN per relay connection (WT_PROXY_OPENED has no request ID)
		let releaseLock!: () => void;
		const prev = this.#openChain;
		this.#openChain = new Promise<void>((res) => {
			releaseLock = res;
		});
		await prev;

		let sessionId: number;
		let maxDatagramSize: number;
		try {
			if (this.#closed || !this.#controlWriter) {
				throw new RelayClosedError("wisp-wt relay closed");
			}
			if (this.#quarantined) {
				throw new RelayRetiredError("wisp-wt relay retired after timeout");
			}
			// Encode before arming the timer so invalid URLs or >16 cert hashes fail
			// immediately without leaving a stray timer to quarantine a healthy relay.
			const openFrame = encodeWtProxyOpenFrame(url, certHashes);
			const opened = await new Promise<{
				sessionId: number;
				maxDatagramSize: number;
			}>((resolve, reject) => {
				const pending: PendingOpen = {
					timedOut: false,
					callbacks,
					resolve: (info) => {
						clearTimeout(timer);
						resolve(info);
					},
					reject: (err) => {
						clearTimeout(timer);
						reject(err);
					},
				};
				const timer = setTimeout(() => {
					pending.timedOut = true;
					// Quarantine this relay from new opens (leaving existing healthy sessions alive)
					this.#quarantined = true;
					this.#onDead();
					reject(
						new Error(
							`wisp-wt upstream open timed out after ${openTimeoutMs}ms`,
						),
					);
				}, openTimeoutMs);

				this.#activeOpen = pending;
				this.#controlWriter!.write(openFrame).catch((err) => {
					if (this.#activeOpen === pending) {
						this.#activeOpen = null;
					}
					clearTimeout(timer);
					reject(err instanceof Error ? err : new Error(String(err)));
				});
			});
			sessionId = opened.sessionId;
			maxDatagramSize = opened.maxDatagramSize;
		} catch (err) {
			this.#scheduleIdleIfEmpty();
			throw err;
		} finally {
			releaseLock();
		}

		let sessionClosed = false;
		const relay = this;
		return {
			maxDatagramSize,
			reliability: "supports-unreliable",
			async sendDatagram(data: Uint8Array): Promise<void> {
				if (sessionClosed || relay.#closed || !relay.#dgramWriter) {
					throw new Error("WebTransport session is closed");
				}
				if (maxDatagramSize <= 0 || data.byteLength > maxDatagramSize) return;
				await relay.#dgramWriter.write(encodeWtProxyDatagram(sessionId, data));
			},
			async createBidi(sendOrder = 0): Promise<WebTransportBidiPair> {
				if (sessionClosed || relay.#closed || !relay.#wt) {
					throw new Error("WebTransport session is closed");
				}
				const bidi = await relay.#wt.createBidirectionalStream({ sendOrder });
				const writer = bidi.writable.getWriter();
				await writer.write(
					encodeSubstreamHeader(STREAM_KIND_WT_PROXY_SUB, sessionId, sendOrder),
				);
				writer.releaseLock();
				return bidi;
			},
			async createUni(sendOrder = 0): Promise<WritableStream<Uint8Array>> {
				if (sessionClosed || relay.#closed || !relay.#wt) {
					throw new Error("WebTransport session is closed");
				}
				if ((relay.#serverCaps & WT_PROXY_CAP_UNI_STREAMS) === 0) {
					throw new Error(
						"wisp-rust relay does not support unidirectional WebTransport streams",
					);
				}
				// Uni streams travel on a carrier bidi stream per wisp-wt wire spec
				const bidi = await relay.#wt.createBidirectionalStream({ sendOrder });
				void bidi.readable.cancel().catch(() => {});
				const writer = bidi.writable.getWriter();
				await writer.write(
					encodeSubstreamHeader(STREAM_KIND_WT_PROXY_UNI, sessionId, sendOrder),
				);
				writer.releaseLock();
				return bidi.writable;
			},
			close(code: number, reason: string): void {
				if (sessionClosed) return;
				sessionClosed = true;
				relay.#sessions.delete(sessionId);
				relay.#dropParked(sessionId);
				void relay.closeSession(sessionId, code, reason);
				relay.#scheduleIdleIfEmpty();
			},
		};
	}

	async closeSession(
		sessionId: number,
		code: number,
		reason: string,
	): Promise<void> {
		if (this.#closed || !this.#controlWriter) return;
		try {
			await this.#controlWriter.write(
				encodeWtProxyCloseFrame(sessionId, code, reason),
			);
		} catch {
			// ignore write errors during close
		}
	}

	#cancelIdle(): void {
		if (this.#idleTimer) {
			clearTimeout(this.#idleTimer);
			this.#idleTimer = null;
		}
	}

	#scheduleIdleIfEmpty(): void {
		if (this.#closed || this.#sessions.size > 0) return;
		this.#cancelIdle();
		this.#idleTimer = setTimeout(() => {
			if (this.#sessions.size === 0) {
				this.#teardown("wisp-wt relay idle timeout");
			}
		}, DEFAULT_RELAY_IDLE_TIMEOUT_MS);
	}

	close(): void {
		this.#teardown("Controller closed");
	}

	#teardown(reason: string): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#cancelIdle();
		this.#onDead();

		if (this.#activeOpen) {
			const pending = this.#activeOpen;
			this.#activeOpen = null;
			pending.reject(new Error(reason));
		}
		for (const sid of Array.from(this.#parked.keys())) {
			this.#dropParked(sid);
		}
		const sessions = Array.from(this.#sessions.values());
		this.#sessions.clear();
		for (const cb of sessions) {
			// Relay failure is ALWAYS an error close (never a clean close)
			cb.onClosed(0, reason, true);
		}
		try {
			this.#wt?.close();
		} catch {
			// ignore
		}
		this.#wt = null;
		this.#controlWriter = null;
		this.#dgramWriter = null;
	}
}

/**
 * Bridges a controller-side `ReadableStream<Uint8Array>` to a page-side `readPort`
 * with explicit credit-based backpressure.
 */
function pumpUpstreamReadableToPort(
	readable: ReadableStream<Uint8Array>,
	readPort: MessagePort,
	trackPump: (port: MessagePort, cancel: () => void) => () => void,
): void {
	const reader = readable.getReader();
	let creditBytes = 0;
	let closed = false;
	let wake: (() => void) | null = null;
	let untrack: (() => void) | null = null;

	const finish = () => {
		if (closed) return;
		closed = true;
		untrack?.();
		untrack = null;
		wake?.();
		wake = null;
		readPort.onmessage = null;
		try {
			readPort.close();
		} catch {
			// ignore
		}
	};

	untrack = trackPump(readPort, () => {
		finish();
		void reader
			.cancel(makeStreamAbortError(0, "session closed"))
			.catch(() => {});
	});

	readPort.onmessage = (ev) => {
		if (closed) return;
		const msg = ev.data as WebTransportStreamMessage | null;
		if (!msg || typeof msg !== "object") return;
		if (msg.type === "credit") {
			creditBytes += msg.bytes;
			wake?.();
			wake = null;
		} else if (msg.type === "stopSending" || msg.type === "reset") {
			finish();
			void reader
				.cancel(makeStreamAbortError(msg.code, msg.reason || "stopped"))
				.catch(() => {});
		}
	};
	readPort.start();

	void (async () => {
		try {
			while (!closed) {
				while (!closed && creditBytes <= 0) {
					await new Promise<void>((res) => {
						wake = res;
					});
				}
				if (closed) break;
				const { value, done } = await reader.read();
				if (done) {
					if (!closed) {
						readPort.postMessage({
							type: "eof",
						} satisfies WebTransportStreamMessage);
					}
					break;
				}
				const bytes =
					value instanceof Uint8Array ? value : new Uint8Array(value);
				const copy = new Uint8Array(bytes.byteLength);
				copy.set(bytes);
				creditBytes -= copy.byteLength;
				if (!closed) {
					readPort.postMessage(
						{
							type: "chunk",
							data: copy,
						} satisfies WebTransportStreamMessage,
						[copy.buffer],
					);
				}
			}
		} catch (err) {
			if (!closed) {
				const code =
					err && typeof err === "object" && "streamErrorCode" in err
						? Number((err as { streamErrorCode?: unknown }).streamErrorCode) ||
							0
						: 0;
				readPort.postMessage({
					type: "reset",
					code,
					reason: err instanceof Error ? err.message : String(err),
				} satisfies WebTransportStreamMessage);
			}
		} finally {
			reader.releaseLock();
			finish();
		}
	})();
}

/**
 * Bridges a page-side `writePort` to a controller-side `WritableStream<Uint8Array>`
 * with per-chunk write acknowledgements for backpressure.
 */
function pumpPortToUpstreamWritable(
	writePort: MessagePort,
	writable: WritableStream<Uint8Array>,
	trackPump: (port: MessagePort, cancel: () => void) => () => void,
): void {
	const writer = writable.getWriter();
	let closed = false;
	let writeChain: Promise<void> = Promise.resolve();
	let untrack: (() => void) | null = null;

	const finish = (notifyErr?: unknown) => {
		if (closed) return;
		closed = true;
		untrack?.();
		untrack = null;
		if (notifyErr !== undefined) {
			const code =
				notifyErr &&
				typeof notifyErr === "object" &&
				"streamErrorCode" in notifyErr
					? Number(
							(notifyErr as { streamErrorCode?: unknown }).streamErrorCode,
						) || 0
					: 0;
			try {
				writePort.postMessage({
					type: "stopSending",
					code,
					reason:
						notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
				} satisfies WebTransportStreamMessage);
			} catch {
				// ignore
			}
		}
		writePort.onmessage = null;
		try {
			writePort.close();
		} catch {
			// ignore
		}
	};

	untrack = trackPump(writePort, () => {
		finish();
		void writer
			.abort(makeStreamAbortError(0, "session closed"))
			.catch(() => {});
	});

	void writer.closed.catch((err) => finish(err));

	writePort.onmessage = (ev) => {
		if (closed) return;
		const msg = ev.data as WebTransportStreamMessage | null;
		if (!msg || typeof msg !== "object") return;
		if (msg.type === "chunk") {
			const bytes =
				msg.data instanceof Uint8Array ? msg.data : new Uint8Array(msg.data);
			const len = bytes.byteLength;
			writeChain = writeChain.then(async () => {
				if (closed) return;
				try {
					await writer.write(bytes);
					if (!closed) {
						writePort.postMessage({
							type: "ack",
							bytes: len,
						} satisfies WebTransportStreamMessage);
					}
				} catch (err) {
					finish(err);
				}
			});
		} else if (msg.type === "eof") {
			writeChain = writeChain.then(async () => {
				if (closed) return;
				try {
					await writer.close();
				} catch {
					// ignore
				} finally {
					finish();
				}
			});
		} else if (msg.type === "reset") {
			finish();
			void writer
				.abort(
					makeStreamAbortError(
						msg.code,
						msg.reason || "WebTransport stream reset",
					),
				)
				.catch(() => {});
		}
	};
	writePort.start();
}

/**
 * Controller-owned WebTransport proxy manager: pools `wisp-rust` WT relays (partitioned
 * per target origin so a blackholed origin cannot stall another) and bridges sessions
 * onto per-session `MessagePort`s.
 */
function certHashesEqual(
	a: Uint8Array[] | undefined,
	b: Uint8Array[] | undefined,
): boolean {
	const lenA = a?.length ?? 0;
	const lenB = b?.length ?? 0;
	if (lenA !== lenB) return false;
	for (let i = 0; i < lenA; i++) {
		const ha = a![i]!;
		const hb = b![i]!;
		if (ha.byteLength !== hb.byteLength) return false;
		for (let j = 0; j < ha.byteLength; j++) {
			if (ha[j] !== hb[j]) return false;
		}
	}
	return true;
}

export class WebTransportProxyManager {
	#config: ControllerWebTransportConfig;
	#generation = 0;
	readonly #relays = new Map<string, WispWtRelayConnection>();
	readonly #allRelays = new Set<WispWtRelayConnection>();
	readonly #activeSessionClosers = new Map<object, Set<() => void>>();

	constructor(config: ControllerWebTransportConfig = {}) {
		this.#config = config;
	}

	setConfig(config: ControllerWebTransportConfig): void {
		const prevUrl = this.#config.wispWtUrl;
		const prevHashes = this.#config.relayCertificateHashes;
		this.#config = config;
		if (
			prevUrl !== config.wispWtUrl ||
			!certHashesEqual(prevHashes, config.relayCertificateHashes)
		) {
			this.closeAll();
		}
	}

	closeOwnerSessions(owner: object): void {
		const closers = this.#activeSessionClosers.get(owner);
		if (!closers) return;
		this.#activeSessionClosers.delete(owner);
		for (const close of Array.from(closers)) {
			close();
		}
	}

	closeAll(): void {
		this.#generation++;
		for (const owner of Array.from(this.#activeSessionClosers.keys())) {
			this.closeOwnerSessions(owner);
		}
		for (const conn of Array.from(this.#allRelays)) {
			conn.close();
		}
		this.#allRelays.clear();
		this.#relays.clear();
	}

	#getRelay(partitionKey: string, relayUrl: string): WispWtRelayConnection {
		const existing = this.#relays.get(partitionKey);
		if (existing && existing.usableForNewOpens) return existing;
		const conn = new WispWtRelayConnection(
			relayUrl,
			() => {
				if (this.#relays.get(partitionKey) === conn) {
					this.#relays.delete(partitionKey);
				}
				if (conn.closed) {
					this.#allRelays.delete(conn);
				}
			},
			this.#config.relayCertificateHashes,
		);
		this.#relays.set(partitionKey, conn);
		this.#allRelays.add(conn);
		return conn;
	}

	async open(
		req: WebTransportOpenRequest,
		resolvedProxy: string | null,
		owner?: object,
	): Promise<WebTransportOpenResult> {
		const { port, ...openArgs } = req;

		// Fail closed if a per-site proxy is required (neither backend honors HTTP/SOCKS proxies)
		if (resolvedProxy) {
			try {
				port.close();
			} catch {
				// ignore
			}
			return {
				result: "failure",
				error: "Per-site proxy routing is not supported for WebTransport",
			};
		}

		let targetUrl: URL;
		try {
			targetUrl = new URL(openArgs.url);
		} catch {
			try {
				port.close();
			} catch {
				// ignore
			}
			return { result: "failure", error: "Invalid WebTransport URL" };
		}

		const wispWtUrl = this.#config.wispWtUrl
			? normalizeWtRelayUrl(this.#config.wispWtUrl)
			: null;
		const customOpen = this.#config.open;
		if (!wispWtUrl && !customOpen) {
			try {
				port.close();
			} catch {
				// ignore
			}
			return {
				result: "failure",
				error: "No wisp-rust WebTransport relay is configured",
			};
		}

		const openGeneration = this.#generation;
		let closed = false;
		let portGone = false;
		const trackedPumps = new Map<MessagePort, () => void>();
		const trackPort = (p: MessagePort, cancel: () => void) => {
			trackedPumps.set(p, cancel);
			return () => {
				trackedPumps.delete(p);
			};
		};
		let session: WebTransportProxySession | null = null;
		let datagramInflight = 0;

		let removeOwnerCloser: (() => void) | null = null;

		const teardown = (code: number, reason: string, isError: boolean) => {
			if (closed) return;
			closed = true;
			removeOwnerCloser?.();
			removeOwnerCloser = null;
			try {
				port.postMessage({
					type: "close",
					closeCode: code,
					reason,
					isError,
				} satisfies WebTransportSessionMessage);
			} catch {
				// ignore
			}
			port.onmessage = null;
			try {
				port.close();
			} catch {
				// ignore
			}
			for (const [p, cancelPump] of Array.from(trackedPumps.entries())) {
				trackedPumps.delete(p);
				try {
					cancelPump();
				} catch {
					// ignore
				}
			}
			trackedPumps.clear();
		};

		const closeDueToClientGone = () => {
			portGone = true;
			if (closed) return;
			if (session) {
				session.close(0, "");
			}
			teardown(0, "", false);
		};

		// Clean up upstream session if the page navigates or worker terminates
		port.addEventListener("close", closeDueToClientGone);
		if (owner) {
			let set = this.#activeSessionClosers.get(owner);
			if (!set) {
				set = new Set();
				this.#activeSessionClosers.set(owner, set);
			}
			set.add(closeDueToClientGone);
			const ownerSet = set;
			removeOwnerCloser = () => {
				ownerSet.delete(closeDueToClientGone);
				if (ownerSet.size === 0) {
					this.#activeSessionClosers.delete(owner);
				}
			};
		}

		const callbacks: WebTransportSessionCallbacks = {
			onDatagram: (data) => {
				if (closed) return;
				const copy = new Uint8Array(data.byteLength);
				copy.set(data);
				try {
					port.postMessage(
						{
							type: "datagram",
							data: copy,
						} satisfies WebTransportSessionMessage,
						[copy.buffer],
					);
				} catch {
					// ignore
				}
			},
			onIncomingBidi: (stream) => {
				if (closed) {
					void stream.readable.cancel().catch(() => {});
					void stream.writable.abort().catch(() => {});
					return;
				}
				const readCh = new MessageChannel();
				const writeCh = new MessageChannel();
				pumpUpstreamReadableToPort(stream.readable, readCh.port1, trackPort);
				pumpPortToUpstreamWritable(writeCh.port1, stream.writable, trackPort);
				try {
					port.postMessage(
						{
							type: "incomingBidi",
							readPort: readCh.port2,
							writePort: writeCh.port2,
						} satisfies WebTransportSessionMessage,
						[readCh.port2, writeCh.port2],
					);
				} catch {
					readCh.port1.close();
					readCh.port2.close();
					writeCh.port1.close();
					writeCh.port2.close();
				}
			},
			onIncomingUni: (stream) => {
				if (closed) {
					void stream.cancel().catch(() => {});
					return;
				}
				const readCh = new MessageChannel();
				pumpUpstreamReadableToPort(stream, readCh.port1, trackPort);
				try {
					port.postMessage(
						{
							type: "incomingUni",
							readPort: readCh.port2,
						} satisfies WebTransportSessionMessage,
						[readCh.port2],
					);
				} catch {
					readCh.port1.close();
					readCh.port2.close();
				}
			},
			onClosed: (code, reason, isError) => {
				teardown(code, reason, isError);
			},
		};

		try {
			if (wispWtUrl) {
				// Partition pool per target origin so one slow/blackholed origin never stalls another
				const partitionKey = `${wispWtUrl}\0${targetUrl.origin}`;
				const openOnRelay = () => {
					if (openGeneration !== this.#generation || portGone || closed) {
						throw new RelayClosedError("WebTransport manager shut down");
					}
					return this.#getRelay(partitionKey, wispWtUrl).openSession(
						openArgs.url,
						openArgs.serverCertificateHashes ?? [],
						callbacks,
						this.#config.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS,
					);
				};
				try {
					try {
						session = await openOnRelay();
					} catch (relayErr) {
						if (
							relayErr instanceof RelayRetiredError &&
							openGeneration === this.#generation &&
							!portGone &&
							!closed
						) {
							session = await openOnRelay();
						} else {
							throw relayErr;
						}
					}
				} catch (wtErr) {
					if (
						!customOpen ||
						openGeneration !== this.#generation ||
						portGone ||
						closed
					) {
						throw wtErr;
					}
					session = await customOpen(openArgs, callbacks);
				}
			} else if (customOpen) {
				session = await customOpen(openArgs, callbacks);
			}
		} catch (err) {
			removeOwnerCloser?.();
			removeOwnerCloser = null;
			try {
				port.close();
			} catch {
				// ignore
			}
			return {
				result: "failure",
				error: err instanceof Error ? err.message : String(err),
			};
		}

		if (!session) {
			removeOwnerCloser?.();
			removeOwnerCloser = null;
			try {
				port.close();
			} catch {
				// ignore
			}
			return {
				result: "failure",
				error: "WebTransport session could not be opened",
			};
		}

		if (portGone || openGeneration !== this.#generation) {
			session.close(0, "");
			removeOwnerCloser?.();
			removeOwnerCloser = null;
			try {
				port.close();
			} catch {
				// ignore
			}
			return {
				result: "failure",
				error: "Client closed before WebTransport session opened",
			};
		}

		// If an early parked upstream WT_PROXY_CLOSE already ran teardown, port already
		// holds the queued `{ type: "close" }` message; return success so the client
		// resolves `ready` and immediately observes the clean close in order.
		if (closed) {
			return {
				result: "success",
				maxDatagramSize: session.maxDatagramSize,
				reliability: session.reliability ?? "supports-unreliable",
			};
		}

		const activeSession = session;
		port.onmessage = (ev) => {
			if (closed) return;
			const msg = ev.data as WebTransportSessionMessage | null;
			if (!msg || typeof msg !== "object") return;
			if (msg.type === "datagram") {
				if (datagramInflight >= MAX_DATAGRAM_BACKLOG) return;
				datagramInflight++;
				const bytes =
					msg.data instanceof Uint8Array ? msg.data : new Uint8Array(msg.data);
				void activeSession
					.sendDatagram(bytes)
					.catch(() => {})
					.finally(() => {
						datagramInflight--;
					});
			} else if (msg.type === "openBidi") {
				void activeSession.createBidi(msg.sendOrder).then(
					(bidi) => {
						if (closed) {
							void bidi.readable.cancel().catch(() => {});
							void bidi.writable.abort().catch(() => {});
							msg.readPort.close();
							msg.writePort.close();
							return;
						}
						pumpUpstreamReadableToPort(bidi.readable, msg.readPort, trackPort);
						pumpPortToUpstreamWritable(msg.writePort, bidi.writable, trackPort);
						port.postMessage({
							type: "streamOpened",
							id: msg.id,
						} satisfies WebTransportSessionMessage);
					},
					(err) => {
						msg.readPort.close();
						msg.writePort.close();
						if (!closed) {
							port.postMessage({
								type: "streamError",
								id: msg.id,
								message: err instanceof Error ? err.message : String(err),
							} satisfies WebTransportSessionMessage);
						}
					},
				);
			} else if (msg.type === "openUni") {
				void activeSession.createUni(msg.sendOrder).then(
					(writable) => {
						if (closed) {
							void writable.abort().catch(() => {});
							msg.writePort.close();
							return;
						}
						pumpPortToUpstreamWritable(msg.writePort, writable, trackPort);
						port.postMessage({
							type: "streamOpened",
							id: msg.id,
						} satisfies WebTransportSessionMessage);
					},
					(err) => {
						msg.writePort.close();
						if (!closed) {
							port.postMessage({
								type: "streamError",
								id: msg.id,
								message: err instanceof Error ? err.message : String(err),
							} satisfies WebTransportSessionMessage);
						}
					},
				);
			} else if (msg.type === "close") {
				activeSession.close(msg.closeCode, msg.reason);
				teardown(msg.closeCode, msg.reason, false);
			}
		};
		port.start();

		return {
			result: "success",
			maxDatagramSize: activeSession.maxDatagramSize,
			reliability: activeSession.reliability ?? "supports-unreliable",
		};
	}
}
