// adapted from https://www.npmjs.com/package/set-cookie-parser, licensed MIT
// we'll be forever in the shadow of node-unblocker or something
import {
	Array_isArray,
	Number,
	TextEncoder_encode,
	_Date,
} from "@/shared/snapshot";

type ParsedCookie = {
	name: string;
	value: string;
	expires?: Date;
	maxAge?: number;
	domain?: string;
	path?: string;
	secure?: boolean;
	httpOnly?: boolean;
	sameSite?: string;
	partitioned?: boolean;
};

const MAX_COOKIE_PAIR_BYTES = 4096;
const MAX_AGE_RE = /^-?\d+$/;
function isNonEmptyString(str: unknown): str is string {
	return typeof str === "string" && !!str.trim();
}

function hasCtlCharacters(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (((code >= 0x00 && code <= 0x1f) || code === 0x7f) && code !== 0x09) {
			return true;
		}
	}

	return false;
}

function cookiePairByteLength(name: string, value: string): number {
	// RFC length checks ignore the '=' separator.
	return TextEncoder_encode(`${name}${value}`).length;
}

function parseString(setCookieValue: string): ParsedCookie | null {
	const parts = setCookieValue.split(";");

	const nameValuePairStr = parts.shift();
	if (!nameValuePairStr) return null;
	if (!nameValuePairStr.trim()) return null;

	const parsed = parseNameValuePair(nameValuePairStr);
	if (!parsed) return null;

	const { name } = parsed;
	const { value } = parsed;

	const cookie: ParsedCookie = {
		name,
		value,
	};

	for (const part of parts.filter(isNonEmptyString)) {
		const sides = part.split("=");
		const key = (sides.shift() || "").trim().toLowerCase();
		const sideValue = sides.join("=").trim();

		if (key === "expires") {
			cookie.expires = new _Date(sideValue);
		} else if (key === "max-age") {
			// RFC 6265 §5.2.2: Max-Age must be an optional leading '-' followed by digits only.
			if (MAX_AGE_RE.test(sideValue)) {
				cookie.maxAge = Number(sideValue);
			}
		} else if (key === "domain") {
			// RFC 6265 §5.2.3: a later empty Domain= resets any earlier Domain to host-only.
			if (sideValue) cookie.domain = sideValue;
			else delete cookie.domain;
		} else if (key === "path") {
			cookie.path = sideValue;
		} else if (key === "secure") {
			cookie.secure = true;
		} else if (key === "httponly") {
			cookie.httpOnly = true;
		} else if (key === "samesite") {
			cookie.sameSite = sideValue;
		} else if (key === "partitioned") {
			cookie.partitioned = true;
		}
		// Unknown attributes are ignored per RFC 6265 §5.2 (never assign cookie[key]).
	}

	return cookie;
}

function parseNameValuePair(
	nameValuePairStr: string,
): { name: string; value: string } | null {
	let name = "";
	let value = "";
	const nameValueArr = nameValuePairStr.split("=");

	if (nameValueArr.length > 1) {
		name = (nameValueArr.shift() || "").trim();
		value = nameValueArr.join("=").trim();
	} else {
		value = nameValuePairStr.trim();
	}

	if (!name && !value) {
		return null;
	}

	if (!name && /^__secure-|^__host-/i.test(value)) {
		return null;
	}

	if (hasCtlCharacters(name) || hasCtlCharacters(value)) {
		return null;
	}

	if (cookiePairByteLength(name, value) > MAX_COOKIE_PAIR_BYTES) {
		return null;
	}

	return { name, value };
}

function parse(input: string | undefined): ParsedCookie[] {
	if (!isNonEmptyString(input)) {
		return [];
	}

	return [input]
		.map((str) => parseString(str))
		.filter((cookie): cookie is ParsedCookie => cookie !== null);
}

function splitCookiesString(cookiesString: unknown): string[] {
	if (Array_isArray(cookiesString)) {
		return cookiesString;
	}
	if (typeof cookiesString !== "string") {
		return [];
	}

	const source = cookiesString;

	const cookiesStrings: string[] = [];
	let pos = 0;
	let start = 0;
	let ch = "";
	let lastComma = 0;
	let nextStart = 0;
	let cookiesSeparatorFound = false;

	function skipWhitespace() {
		while (pos < source.length && /\s/.test(source.charAt(pos))) {
			pos += 1;
		}

		return pos < source.length;
	}

	function notSpecialChar() {
		ch = source.charAt(pos);
		return ch !== "=" && ch !== ";" && ch !== ",";
	}

	while (pos < source.length) {
		start = pos;
		cookiesSeparatorFound = false;

		while (skipWhitespace()) {
			ch = source.charAt(pos);
			if (ch === ",") {
				lastComma = pos;
				pos += 1;

				skipWhitespace();
				nextStart = pos;

				while (pos < source.length && notSpecialChar()) {
					pos += 1;
				}

				if (pos < source.length && source.charAt(pos) === "=") {
					cookiesSeparatorFound = true;
					pos = nextStart;
					cookiesStrings.push(source.substring(start, lastComma));
					start = pos;
				} else {
					pos = lastComma + 1;
				}
			} else {
				pos += 1;
			}
		}

		if (!cookiesSeparatorFound || pos >= source.length) {
			cookiesStrings.push(source.substring(start, source.length));
		}
	}

	return cookiesStrings;
}

export default parse;
export { parse, parseNameValuePair, parseString, splitCookiesString };
