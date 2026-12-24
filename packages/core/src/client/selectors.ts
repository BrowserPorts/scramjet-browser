/**
 * Attribute selectors over the page-visible DOM.
 *
 * A page cannot see `scramjet-attr-*`. Attribute selectors for rewritten
 * attributes instead match the author's value in the mirror, while ordinary
 * attributes keep native matching. This works inside selector lists and
 * functional pseudo-classes because each attribute selector is replaced in
 * place. Stylesheet selectors are outside this DOM API layer.
 *
 * https://drafts.csswg.org/selectors/#attribute-selectors
 */

import { isInternalAttribute, mirrorAttributeName } from "@client/attributes";
import {
	Array_indexOf,
	Number_parseInt,
	String_charCodeAt,
	String_fromCodePoint,
	String_startsWith,
	String_substring,
	String_toLowerCase,
} from "@/shared/snapshot";

/** A simple selector that matches no element, valid anywhere `[attr]` is. */
const NEVER = ":not(*)";

// The null-namespace attribute names in htmlRules whose live value can differ
// from the page-visible one. The `on*` names use the event-handler rule.
const MIRRORED_NAMES = [
	"src",
	"href",
	"data",
	"action",
	"formaction",
	"poster",
	"ping",
	"background",
	"codebase",
	"archive",
	"sandbox",
	"integrity",
	"nonce",
	"csp",
	"credentialless",
	"srcset",
	"imagesrcset",
	"srcdoc",
	"style",
	"target",
	"formtarget",
	"content",
];

function canHaveMirror(name: string): boolean {
	return (
		Array_indexOf(MIRRORED_NAMES, name) !== -1 || String_startsWith(name, "on")
	);
}

function isHex(c: number): boolean {
	return (
		(c >= 0x30 && c <= 0x39) ||
		(c >= 0x41 && c <= 0x46) ||
		(c >= 0x61 && c <= 0x66)
	);
}

function isWhitespace(c: number): boolean {
	return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d;
}

/**
 * Skip a CSS comment (`/* ... *\/`) starting at `i` if present, returning the
 * index just past the comment (or `i` if no comment starts there).
 */
function skipComment(s: string, i: number): number {
	if (
		i + 1 < s.length &&
		String_charCodeAt(s, i) === 0x2f &&
		String_charCodeAt(s, i + 1) === 0x2a
	) {
		i += 2;
		while (i < s.length) {
			if (
				String_charCodeAt(s, i) === 0x2a &&
				i + 1 < s.length &&
				String_charCodeAt(s, i + 1) === 0x2f
			) {
				return i + 2;
			}
			i++;
		}
		return s.length;
	}
	return i;
}

function skipWsAndComments(s: string, i: number): number {
	for (;;) {
		while (i < s.length && isWhitespace(String_charCodeAt(s, i))) i++;
		const next = skipComment(s, i);
		if (next === i) return i;
		i = next;
	}
}

/**
 * The index just past the `]` closing the attribute selector opened at
 * `start`, skipping strings, comments, and escapes, or -1 when unclosed.
 */
function closingBracket(selector: string, start: number): number {
	let quote = 0;
	for (let i = start + 1; i < selector.length; i++) {
		const c = String_charCodeAt(selector, i);
		if (c === 0x5c) {
			i++;
			continue;
		}
		if (quote) {
			if (c === quote) quote = 0;
			continue;
		}
		const afterComment = skipComment(selector, i);
		if (afterComment !== i) {
			i = afterComment - 1;
			continue;
		}
		if (c === 0x22 || c === 0x27) quote = c;
		else if (c === 0x5d) return i + 1;
	}

	return -1;
}

/**
 * The attribute name an attribute selector's body tests for, with its CSS
 * escapes decoded and its namespace prefix noted.
 */
function attributeName(body: string): {
	name: string;
	start: number;
	end: number;
	namespaced: boolean;
	namespacePrefix: string;
} {
	let i = skipWsAndComments(body, 0);
	let start = i;

	const ident = (): string => {
		let out = "";
		while (i < body.length) {
			const c = String_charCodeAt(body, i);
			if (c === 0x5c) {
				i++;
				let hex = "";
				while (
					hex.length < 6 &&
					i < body.length &&
					isHex(String_charCodeAt(body, i))
				) {
					hex += body[i++];
				}
				if (hex.length > 0) {
					if (i < body.length && isWhitespace(String_charCodeAt(body, i))) {
						i++;
					}
					const point = Number_parseInt(hex, 16);
					out += String_fromCodePoint(
						point === 0 || point > 0x10ffff ? 0xfffd : point,
					);
				} else if (i < body.length) {
					out += body[i++];
				}
				continue;
			}
			// stop at comments, whitespace, namespace separator, or matcher
			if (
				(c === 0x2f &&
					i + 1 < body.length &&
					String_charCodeAt(body, i + 1) === 0x2a) ||
				isWhitespace(c) ||
				c === 0x7c || // |
				c === 0x3d || // =
				c === 0x7e || // ~
				c === 0x5e || // ^
				c === 0x24 || // $
				c === 0x2a // *
			) {
				break;
			}
			out += body[i++];
		}

		return out;
	};

	// `*|name`, `ns|name` and `|name` - the part before a lone `|` (one that
	// is not the start of `|=`) is a namespace prefix
	let name = String_charCodeAt(body, i) === 0x2a ? (i++, "*") : ident();
	let namespaced = false;
	let namespacePrefix = "";
	if (
		String_charCodeAt(body, i) === 0x7c &&
		String_charCodeAt(body, i + 1) !== 0x3d
	) {
		namespaced = true;
		namespacePrefix = name;
		i++;
		start = i;
		name = ident();
	}

	return { name, start, end: i, namespaced, namespacePrefix };
}

/**
 * `selector` with internal attributes hidden and mirrored attributes matched
 * against their page-visible value. Null means the native selector is enough.
 */
export function rewriteAttributeSelectors(selector: string): string | null {
	let out = "";
	let last = 0;
	let changed = false;
	let quote = 0;

	for (let i = 0; i < selector.length; i++) {
		const c = String_charCodeAt(selector, i);
		if (c === 0x5c) {
			i++;
			continue;
		}
		if (quote) {
			if (c === quote) quote = 0;
			continue;
		}
		const afterComment = skipComment(selector, i);
		if (afterComment !== i) {
			i = afterComment - 1;
			continue;
		}
		if (c === 0x22 || c === 0x27) {
			quote = c;
			continue;
		}
		if (c !== 0x5b) continue;

		const end = closingBracket(selector, i);
		// unterminated: the parser closes it at the end of the input
		const stop = end === -1 ? selector.length : end;
		const body = String_substring(
			selector,
			i + 1,
			end === -1 ? stop : stop - 1,
		);
		const attribute = attributeName(body);
		if (isInternalAttribute(attribute.name)) {
			out += String_substring(selector, last, i) + NEVER;
			last = stop;
			changed = true;
		} else if (
			!attribute.namespaced ||
			attribute.namespacePrefix === "" ||
			attribute.namespacePrefix === "*"
		) {
			const name = String_toLowerCase(attribute.name);
			if (canHaveMirror(name)) {
				const mirrorName = mirrorAttributeName(name);
				const original = String_substring(selector, i, stop);
				const mirror =
					"[" +
					String_substring(body, 0, attribute.start) +
					mirrorName +
					String_substring(body, attribute.end) +
					"]";
				// Never match the live `nonce` attribute directly: Scramjet stamps
				// its own realm CSP nonce there without a mirror, so matching live
				// `[nonce^=...]` would leak the secret nonce character-by-character.
				const replacement =
					name === "nonce"
						? mirror
						: `:is(${original}:not([${mirrorName}]),${mirror})`;
				out += String_substring(selector, last, i) + replacement;
				last = stop;
				changed = true;
			}
		}
		i = stop - 1;
	}

	if (!changed) return null;

	return out + String_substring(selector, last);
}
