import { type Cookie, cookieListFor } from "@/shared/cookie";
import { isPotentiallyTrustworthy, isPublicSuffix } from "@/shared/domain";
import { Arguments, Returns, idlUSVString } from "@client/webidl";
import { parse as parseSetCookie } from "@/shared/set-cookie-parser";

import {
	_Date,
	_URL,
	Math_trunc,
	String_charCodeAt,
	String_indexOf,
	String_startsWith,
	String_substring,
	String_toLowerCase,
	TypeError,
	drain,
} from "@/shared/snapshot";
import { ScramjetClient } from "@client/client";
import {
	readCookieInit,
	readCookieStoreDeleteOptions,
	readCookieStoreGetOptions,
} from "@client/helpers";

export const enabled = (_client: ScramjetClient, self: Self) =>
	"CookieStore" in self;
export default function (client: ScramjetClient, self: Self) {
	const assertAccessible = (method: string): void => {
		if (
			client.sandboxedOrigin ||
			client.siteOrigin === null ||
			client.siteOrigin === "null" ||
			!isPotentiallyTrustworthy(client.url)
		) {
			throw client.errors.domException("SecurityError", {
				execute: method,
				on: "CookieStore",
				detail: "The operation is insecure.",
			});
		}
	};

	/**
	 * A stored cookie as the Cookie Store API reports it.
	 *
	 * The jar keeps every domain dot-prefixed and tracks host-only separately;
	 * this API says a host-only cookie has a null domain and a domain cookie
	 * reports the bare domain.
	 */
	const toCookieListItem = (cookie: Cookie): CookieListItem => {
		const sameSite = String_toLowerCase(cookie.sameSite ?? "lax");

		return {
			name: cookie.name,
			value: cookie.value,
			domain: cookie.hostOnly ? null : String_substring(cookie.domain!, 1),
			path: cookie.path!,
			expires: cookie.expires ?? null,
			secure: !!cookie.secure,
			// the jar tolerates whatever a Set-Cookie header spelled; this API is
			// an enum, and its own default matches the jar's
			sameSite: sameSite === "strict" || sameSite === "none" ? sameSite : "lax",
			// reported as stored; partitioned and unpartitioned cookies carry
			// distinct identities in the jar, though top-level site partition keys
			// are not yet tracked separately
			partitioned: !!cookie.partitioned,
		};
	};

	/**
	 * https://cookiestore.spec.whatwg.org/#query-cookies
	 *
	 * `url` is only ever the current document's URL in a window — the spec
	 * reserves a different in-scope URL for service workers — so once it has
	 * been validated there is nothing left for it to select.
	 */
	const query = (name?: string, url?: string): CookieListItem[] => {
		if (url !== undefined) {
			const parsed = new _URL(url, client.url);
			// compared without the fragment, which is not part of a cookie's
			// scope and which the document's own URL may or may not carry
			parsed.hash = "";
			const current = new _URL(client.url.href);
			current.hash = "";

			if (parsed.href !== current.href) {
				throw new TypeError(
					"Cookies can only be read for the current document's URL.",
				);
			}
		}

		const cookies = cookieListFor(client.context.cookieJar, client.url, true);
		const items: CookieListItem[] = [];

		for (const cookie of drain(cookies)) {
			if (name !== undefined && cookie.name !== name) continue;
			items[items.length] = toCookieListItem(cookie);
		}

		return items;
	};

	/**
	 * WebIDL overload resolution between a `(USVString)` and a `(dictionary)`
	 * overload of the same arity: an object (including `document.all`, whose
	 * `typeof` is `"undefined"` per Annex B) or function picks the dictionary,
	 * and so do null and undefined. Everything else is converted as a string.
	 * https://webidl.spec.whatwg.org/#es-overloads
	 */
	const isDictionaryArgument = (value: unknown): boolean =>
		value === undefined ||
		value === null ||
		typeof value === "undefined" ||
		typeof value === "object" ||
		typeof value === "function";

	/**
	 * The `(CookieStoreGetOptions)` overload of `get` and `getAll`.
	 */
	const queryOptions = (
		value: unknown,
		rejectEmpty: boolean,
	): CookieListItem[] => {
		const { name, url } = readCookieStoreGetOptions(value);

		if (rejectEmpty && name === undefined && url === undefined) {
			throw new TypeError("CookieStoreGetOptions must not be empty.");
		}

		return query(name, url);
	};

	type WriteInit = ReturnType<typeof readCookieInit>;

	/**
	 * https://cookiestore.spec.whatwg.org/#set-a-cookie
	 *
	 * Validates and serializes a CookieStore write locally — never delegating
	 * to the native `CookieStore`, which would validate against the proxy
	 * origin or leak real proxy-origin cookies.
	 */
	const serialize = (init: WriteInit, method: string): string => {
		const fail = (detail: string): never => {
			throw client.errors.typeError({
				execute: method,
				on: "CookieStore",
				detail,
			});
		};

		const { name, value } = init;

		if (String_indexOf(name, ";") !== -1) {
			fail("Cookie name cannot contain ';'.");
		}
		if (String_indexOf(name, "=") !== -1) {
			fail("Cookie name cannot contain '='.");
		}
		if (String_indexOf(value, ";") !== -1) {
			fail("Cookie value cannot contain ';'.");
		}
		if (name === "" && String_indexOf(value, "=") !== -1) {
			fail("Cookie value cannot contain '=' if the name is empty.");
		}

		let domain = init.domain;
		if (domain !== null) {
			domain = String_toLowerCase(domain);
			if (String_startsWith(domain, ".")) {
				fail("Cookie domain cannot start with '.'.");
			}

			const host = String_toLowerCase(client.url.hostname);
			const suffix = String_substring(host, host.length - domain.length - 1);
			if (domain !== host && suffix !== `.${domain}`) {
				fail("Cookie domain must domain-match the current host.");
			}
			// Reject public suffixes (when different from host, already rejected
			// above, or when equal to a public suffix like a bare TLD; CookieStore
			// also rejects explicit domain matching a public suffix on non-localhost).
			if (isPublicSuffix(domain) && domain !== host) {
				fail("Cookie domain cannot be a public suffix.");
			}
		}

		let path = init.path;
		if (!String_startsWith(path, "/")) {
			fail("Cookie path must start with '/'.");
		}
		if (hasHeaderMetacharacter(path)) {
			fail("Cookie path must not contain ';' or a control character.");
		}
		// Per CookieStore spec, append trailing '/' if not already present.
		if (path[path.length - 1] !== "/") path += "/";

		if (String_startsWith(String_toLowerCase(name), "__host-")) {
			if (domain !== null || path !== "/") {
				fail(
					"Cookies with '__Host-' prefix must have a null domain and path '/'.",
				);
			}
		}

		let cookie = `${name}=${value}`;
		if (domain !== null) cookie += `; Domain=${domain}`;
		cookie += `; Path=${path}`;
		if (init.expires !== null) cookie += `; Max-Age=${toMaxAge(init.expires)}`;
		cookie += `; Secure; SameSite=${init.sameSite}`;
		if (init.partitioned) cookie += "; Partitioned";

		if (parseSetCookie(cookie).length === 0) {
			fail("Cookie name or value is invalid.");
		}

		return cookie;
	};

	const findMatchingCookie = (
		name: string,
		domain: string | null,
		path: string,
		partitioned: boolean,
	): CookieListItem | null => {
		const normPath = path[path.length - 1] === "/" ? path : path + "/";
		const host = String_toLowerCase(client.url.hostname);
		const normDomain =
			domain === null
				? null
				: isPublicSuffix(String_toLowerCase(domain)) &&
					  String_toLowerCase(domain) === host
					? null
					: String_toLowerCase(domain);
		const list = cookieListFor(client.context.cookieJar, client.url, true);
		for (const c of drain(list)) {
			const item = toCookieListItem(c);
			if (
				item.name === name &&
				item.domain === normDomain &&
				item.path === normPath &&
				item.partitioned === partitioned
			) {
				return item;
			}
		}
		return null;
	};

	const dispatchChange = (
		target: CookieStore,
		before: CookieListItem | null,
		after: CookieListItem | null,
	): void => {
		const NativeChangeEvent =
			client.nativeStore.get("window")?.CookieChangeEvent?.value ??
			(self as unknown as { CookieChangeEvent?: typeof CookieChangeEvent })
				.CookieChangeEvent;
		if (typeof NativeChangeEvent !== "function") return;
		if (after) {
			if (
				before &&
				before.value === after.value &&
				before.expires === after.expires &&
				before.sameSite === after.sameSite &&
				before.partitioned === after.partitioned
			) {
				return;
			}
			const ev = new NativeChangeEvent("change", {
				changed: [after],
				deleted: [],
			});
			client.dispatchEvent(target, ev);
		} else if (before) {
			const ev = new NativeChangeEvent("change", {
				changed: [],
				deleted: [{ ...before, value: undefined } as CookieListItem],
			});
			client.dispatchEvent(target, ev);
		}
	};

	const commit = async (
		target: CookieStore,
		init: WriteInit,
		cookie: string,
	): Promise<void> => {
		const before = findMatchingCookie(
			init.name,
			init.domain,
			init.path,
			init.partitioned,
		);
		await client.context.cookieJar.setCookies(cookie, client.url, true);
		// unlike the `document.cookie` setter this awaits the sync: the returned
		// promise is what a caller sequences a following fetch() behind, so it
		// has to mean the cookie will actually be on that request
		await client.init.sendSetCookie([{ url: client.url, cookie }]);
		const after = findMatchingCookie(
			init.name,
			init.domain,
			init.path,
			init.partitioned,
		);
		dispatchChange(target, before, after);
	};

	client.Intercept(
		class extends CookieStore {
			@Returns("Promise<CookieListItem?>")
			@Arguments("optional (USVString or CookieStoreGetOptions)")
			async get(
				nameOrOptions?: string | CookieStoreGetOptions,
			): Promise<CookieListItem | null> {
				void new client.native.CookieStore(this).onchange;
				assertAccessible("get");

				const items = isDictionaryArgument(nameOrOptions)
					? queryOptions(nameOrOptions, true)
					: query(idlUSVString(nameOrOptions));

				return items.length ? items[0] : null;
			}

			@Returns("Promise<CookieList>")
			@Arguments("optional (USVString or CookieStoreGetOptions)")
			async getAll(
				nameOrOptions?: string | CookieStoreGetOptions,
			): Promise<CookieList> {
				void new client.native.CookieStore(this).onchange;
				assertAccessible("getAll");

				return isDictionaryArgument(nameOrOptions)
					? queryOptions(nameOrOptions, false)
					: query(idlUSVString(nameOrOptions));
			}

			// `set` is the one member whose overloads differ in arity rather than
			// in type, so the argument *count* picks it — `set("a", undefined)` is
			// the two-argument form with the value "undefined", while `set("a")` is
			// the dictionary form and fails to convert.
			@Returns("Promise<undefined>")
			@Arguments("(USVString or CookieInit)", "optional USVString")
			async set(
				nameOrOptions: string | CookieInit,
				value?: string,
			): Promise<void> {
				void new client.native.CookieStore(this).onchange;
				assertAccessible("set");

				if (arguments.length > 1) {
					const init: WriteInit = {
						name: idlUSVString(nameOrOptions),
						value: idlUSVString(value),
						domain: null,
						path: "/",
						expires: null,
						sameSite: "strict",
						partitioned: false,
					};
					const cookie = serialize(init, "set");

					return commit(this, init, cookie);
				}

				const {
					domain,
					expires,
					name,
					partitioned,
					path,
					sameSite,
					value: cookieValue,
				} = readCookieInit(nameOrOptions);

				const init: WriteInit = {
					name,
					value: cookieValue,
					domain,
					path,
					expires,
					sameSite,
					partitioned,
				};
				const cookie = serialize(init, "set");

				return commit(this, init, cookie);
			}

			/** A delete is a write of an empty value that already expired. */
			@Returns("Promise<undefined>")
			@Arguments("(USVString or CookieStoreDeleteOptions)")
			async delete(
				nameOrOptions: string | CookieStoreDeleteOptions,
			): Promise<void> {
				void new client.native.CookieStore(this).onchange;
				assertAccessible("delete");

				const expired = {
					value: "",
					// the epoch is unconditionally in the past, which is the jar's
					// signal to drop the record rather than store a dead one
					expires: 0,
					sameSite: "strict" as const,
				};

				if (!isDictionaryArgument(nameOrOptions)) {
					const init: WriteInit = {
						...expired,
						name: idlUSVString(nameOrOptions),
						domain: null,
						path: "/",
						partitioned: false,
					};
					const cookie = serialize(init, "delete");

					return commit(this, init, cookie);
				}

				const { domain, name, partitioned, path } =
					readCookieStoreDeleteOptions(nameOrOptions);

				const init: WriteInit = {
					...expired,
					name,
					domain,
					path,
					partitioned,
				};
				const cookie = serialize(init, "delete");

				return commit(this, init, cookie);
			}
		},
	);
}

/**
 * A character an attribute value cannot carry into Set-Cookie text: ';' opens
 * the next attribute, and a control character is one the jar's parser drops
 * off the wire and one a real header could not carry at all. The parser
 * applies this rule to a cookie's name and value itself, but an attribute we
 * concatenate the text out of has to be checked before it goes in.
 */
function hasHeaderMetacharacter(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = String_charCodeAt(value, i);
		// ';', DEL, and C0 except TAB — the parser's own rule for a name/value
		if (code === 0x3b || code === 0x7f || (code <= 0x1f && code !== 0x09)) {
			return true;
		}
	}

	return false;
}

/**
 * An absolute expiry as a Max-Age. The jar is fed Set-Cookie text, and Max-Age
 * is the attribute that survives without a date format — a non-positive one is
 * already its signal to drop the cookie, which is what a past expiry means.
 */
function toMaxAge(expires: number): number {
	const seconds = (expires - _Date.now()) / 1000;
	if (seconds <= 0) return 0;

	// truncating a sub-second expiry to 0 would read as a deletion
	return seconds < 1 ? 1 : Math_trunc(seconds);
}
