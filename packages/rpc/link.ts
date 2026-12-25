import {
	type MethodsDefinition,
	type RpcDescription,
	RpcHelper,
} from "./helper";

// Snapshot built-ins before any page script can patch Function.prototype.call or Map/Set/MessagePort/Object methods
const Reflect_apply = Reflect.apply;
const Object_keys = Object.keys;
const Array_from = Array.from;
const Map_get = Map.prototype.get;
const Map_set = Map.prototype.set;
const Map_has = Map.prototype.has;
const Map_clear = Map.prototype.clear;
const Set_add = Set.prototype.add;
const Set_delete = Set.prototype.delete;
const Set_clear = Set.prototype.clear;
const MessagePort_postMessage = MessagePort.prototype.postMessage;
const MessagePort_start = MessagePort.prototype.start;
const MessagePort_close = MessagePort.prototype.close;
const EventTarget_addEventListener = EventTarget.prototype.addEventListener;
const MessageEvent_data = Object.getOwnPropertyDescriptor(
	MessageEvent.prototype,
	"data",
)?.get;

/**
 * One MessagePort shared by several RPC channels. RpcHelper already namespaces its messages under
 * its id, so each channel (the transport, a storage plugin, an input plugin) gets its own helper on
 * the same port, and a message for a channel nobody opened is ignored.
 */
export class RpcLink {
	#channels = new Map<string, RpcHelper<any, any>>();
	#closeListeners = new Set<() => void>();
	#closed = false;

	constructor(public port: MessagePort) {
		Reflect_apply(EventTarget_addEventListener, port, [
			"message",
			(event: Event) => {
				const data = MessageEvent_data
					? Reflect_apply(MessageEvent_data, event, [])
					: (event as MessageEvent).data;
				if (!data || typeof data !== "object") return;
				const keys = Object_keys(data);
				for (let i = 0; i < keys.length; i++) {
					const helper = Reflect_apply(Map_get, this.#channels, [keys[i]]);
					if (helper) helper.recieve(data);
				}
			},
		]);
		Reflect_apply(EventTarget_addEventListener, port, [
			"messageerror",
			(event: Event) => {
				console.error("RpcLink port messageerror (this should never happen!)", event);
			},
		]);
		Reflect_apply(EventTarget_addEventListener, port, [
			"close",
			() => {
				this.#notifyClosed();
			},
		]);
		Reflect_apply(MessagePort_start, port, []);
	}

	/** Opens a channel; methods answer the other side's calls, and the helper makes calls to it */
	channel<Local extends RpcDescription, Remote extends RpcDescription>(
		id: string,
		methods: MethodsDefinition<Local>
	): RpcHelper<Local, Remote> {
		if (Reflect_apply(Map_has, this.#channels, [id])) throw new Error(`RPC channel ${id} is already open`);
		const helper = new RpcHelper<Local, Remote>(methods, id, (data, transfer) =>
			Reflect_apply(MessagePort_postMessage, this.port, [data, transfer as any])
		);
		Reflect_apply(Map_set, this.#channels, [id, helper]);
		return helper;
	}

	onClose(listener: () => void): () => void {
		if (this.#closed) {
			listener();
			return () => {};
		}
		Reflect_apply(Set_add, this.#closeListeners, [listener]);
		return () => {
			Reflect_apply(Set_delete, this.#closeListeners, [listener]);
		};
	}

	#notifyClosed() {
		if (this.#closed) return;
		this.#closed = true;
		Reflect_apply(Map_clear, this.#channels, []);
		const listeners = Array_from(this.#closeListeners);
		Reflect_apply(Set_clear, this.#closeListeners, []);
		for (let i = 0; i < listeners.length; i++) {
			try {
				listeners[i]();
			} catch {}
		}
	}

	close() {
		this.#notifyClosed();
		try {
			Reflect_apply(MessagePort_close, this.port, []);
		} catch {}
	}
}
