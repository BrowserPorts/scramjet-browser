import {
	Array_join,
	Array_sort,
	Object_setPrototypeOf,
	Reflect_construct,
	String,
	String_fromCharCode,
	String_indexOf,
	String_split,
	String_startsWith,
	String_substring,
	String_toLowerCase,
	TextEncoder_encode,
	_WeakMap,
	btoa,
	drain,
} from "@/shared/snapshot";
import { carriedHeaderName, uncarriedHeaderName } from "@/shared/headers";
import { iswindow } from "@client/entry";
import { ScramjetClient } from "@client/client";
import { Arguments, Constructor, Returns, Type } from "@client/webidl";

export const enabled = (client: ScramjetClient, self: Self) =>
	"XMLHttpRequest" in self;

export default function (client: ScramjetClient) {
	const xhrAuth = new _WeakMap<
		XMLHttpRequest,
		{ header: string | null; pageSetAuth: boolean }
	>();

	const encodeBasicAuth = (username: string, password: string): string => {
		const bytes = TextEncoder_encode(`${username}:${password}`);
		let binary = "";
		for (let i = 0; i < bytes.length; i++) {
			binary += String_fromCharCode(bytes[i]);
		}
		return "Basic " + btoa(binary);
	};

	client.Intercept(
		class extends XMLHttpRequest {
			@Constructor()
			static konstructor() {
				const controlled =
					iswindow && !client.isControlled ? client.controlledClient() : null;
				if (controlled) {
					const ControlledXHR = new controlled.native.window(controlled.global)
						.XMLHttpRequest;
					const newTarget = client.activeNewTarget;
					const xhr =
						typeof newTarget === "function"
							? Reflect_construct(ControlledXHR, [], newTarget)
							: new ControlledXHR();
					if (
						typeof newTarget !== "function" ||
						typeof newTarget.prototype !== "object" ||
						newTarget.prototype === null
					) {
						Object_setPrototypeOf(xhr, this.prototype);
					}

					return xhr;
				}

				return new this();
			}

			@Arguments(
				"ByteString",
				"USVString",
				"optional boolean",
				"optional USVString?",
				"optional USVString?",
			)
			@Returns("undefined")
			open(
				method: string,
				url: string,
				isAsync?: boolean,
				username?: string | null,
				password?: string | null,
			): void {
				const credentials: RequestCredentials = super.withCredentials
					? "include"
					: "same-origin";
				const rewritten = client.rewriteUrl(url, { mode: "cors", credentials });

				if (arguments.length >= 3 && isAsync === false) {
					// not a scramjet limitation: Chromium has removed synchronous XHR
					// outright, so refusing it here is what the page would see from the
					// browser anyway. the xhr spec still allows it from a document
					// https://xhr.spec.whatwg.org/#the-open()-method
					throw client.errors.domException("InvalidAccessError", {
						execute: "open",
						on: "XMLHttpRequest",
						detail: "Synchronous requests are not supported.",
					});
				}

				const hasCreds =
					(username !== undefined && username !== null) ||
					(password !== undefined && password !== null);
				// Never pass username/password to native `super.open`, which would
				// poison the shared proxy origin's HTTP Basic Auth cache. Apply
				// Basic Authorization in `send()` only if the page sets none.
				if (arguments.length < 3) {
					super.open(method, rewritten);
				} else {
					super.open(method, rewritten, isAsync);
				}
				xhrAuth.set(this, {
					header: hasCreds
						? encodeBasicAuth(
								username == null ? "" : String(username),
								password == null ? "" : String(password),
							)
						: null,
					pageSetAuth: false,
				});
			}

			@Arguments("ByteString", "ByteString")
			@Returns("undefined")
			setRequestHeader(name: string, value: string): void {
				super.setRequestHeader(name, value);
				if (String_toLowerCase(String(name)) === "authorization") {
					const state = xhrAuth.get(this);
					if (state) state.pageSetAuth = true;
				}
			}

			@Arguments("optional (Document or XMLHttpRequestBodyInit)?")
			@Returns("undefined")
			send(body?: Document | XMLHttpRequestBodyInit | null): void {
				const state = xhrAuth.get(this);
				if (state?.header && !state.pageSetAuth) {
					const authHeader = state.header;
					state.header = null;
					try {
						super.setRequestHeader("Authorization", authHeader);
					} catch {
						// invalid state is native `send()`'s error to throw
					}
				}
				if (arguments.length === 0) return super.send();
				return super.send(body);
			}

			@Type("USVString")
			get responseURL() {
				const url = super.responseURL;

				return String_startsWith(url, client.context.prefix.href)
					? client.unrewriteUrl(url)
					: url;
			}

			@Returns("ByteString?")
			@Arguments("ByteString")
			getResponseHeader(name: string): string | null {
				return super.getResponseHeader(carriedHeaderName(name));
			}

			@Returns("ByteString")
			@Arguments()
			getAllResponseHeaders(): string {
				const raw = super.getAllResponseHeaders();
				if (!raw) return raw;

				const restored: { name: string; line: string }[] = [];
				const lines = String_split(raw, "\r\n");

				for (const line of drain(lines)) {
					const colon = String_indexOf(line, ":");
					if (colon === -1) continue;

					const carried = uncarriedHeaderName(String_substring(line, 0, colon));
					if (carried === null) continue;

					const name = String_toLowerCase(carried);
					// the value keeps the separator and its leading space verbatim
					restored[restored.length] = {
						name,
						line: name + String_substring(line, colon),
					};
				}

				// a carrier sorts under `x-`, and the name it stands for almost never
				// does, so the list has to be re-sorted rather than filtered in place.
				// by name, not by line: "sort and combine" orders the names, and `-`
				// sorting before `:` would otherwise put
				// `content-security-policy-report-only` ahead of
				// `content-security-policy`
				// https://fetch.spec.whatwg.org/#concept-header-list-sort-and-combine
				Array_sort(restored, (a, b) =>
					a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
				);

				const out: string[] = [];
				for (let i = 0; i < restored.length; i++) out[i] = restored[i].line;

				return out.length ? Array_join(out, "\r\n") + "\r\n" : "";
			}
		},
	);
}
