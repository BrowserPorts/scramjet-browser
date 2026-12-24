import {
	URLMeta,
	isFragmentOnly,
	rewriteUrl,
	unrewriteUrl,
} from "@rewriters/url";
import { ScramjetContext } from "@/shared";
import { providers } from "@/shared/providers";
import { Tap } from "@/Tap";
import {
	Array_pop,
	Array_push,
	String,
	String_charCodeAt,
	String_codePointAt,
	String_fromCodePoint,
	String_slice,
	String_trim,
} from "@/shared/snapshot";

/**
 * The production a piece of CSS is: a whole stylesheet, a declaration list (a
 * style attribute, `cssText`) or one value (`setProperty`, a font face
 * descriptor). Scramjet's own rewriter treats them alike; a provider or a code
 * plugin that parses CSS needs to know which grammar to use.
 */
export type CssKind = "stylesheet" | "declarations" | "value";

export function rewriteCss(
	css: string,
	context: ScramjetContext,
	meta: URLMeta,
	kind: CssKind = "stylesheet",
) {
	const result = { source: handleCss("rewrite", css, context, meta, kind) };
	const hooks = context.hooks?.rewriter.code;
	if (hooks)
		Tap.dispatchSync(hooks.css, { meta, direction: "rewrite", kind }, result);

	return result.source;
}

export function unrewriteCss(
	css: string,
	context: ScramjetContext,
	kind: CssKind = "stylesheet",
) {
	const result = {
		source: handleCss("unrewrite", css, context, undefined, kind),
	};
	const hooks = context.hooks?.rewriter.code;
	if (hooks)
		Tap.dispatchSync(
			hooks.css,
			{
				meta: { base: context.prefix, origin: context.prefix } as URLMeta,
				direction: "unrewrite",
				kind,
			},
			result,
		);

	return result.source;
}

function asciiLower(code: number): number {
	return code >= 0x41 && code <= 0x5a ? code + 0x20 : code;
}

function matchesAsciiLowerAt(
	css: string,
	index: number,
	needle: string,
): boolean {
	if (index + needle.length > css.length) return false;
	for (let j = 0; j < needle.length; j++) {
		if (
			asciiLower(String_charCodeAt(css, index + j)) !==
			String_charCodeAt(needle, j)
		) {
			return false;
		}
	}
	return true;
}

/**
 * Whether `css` may contain a URL reference (`url()`, `src()`, `image-set()`,
 * `@import`, or a backslash escape that could spell one). Most CSS values
 * (transforms, colors, custom properties) have none of these, so the caller
 * can skip tokenization altogether.
 */
export function cssMayHoldUrl(css: string): boolean {
	const len = css.length;
	for (let i = 0; i < len; i++) {
		const c = asciiLower(String_charCodeAt(css, i));
		if (c === 0x5c) return true; // backslash escape
		if (c === 0x75 && matchesAsciiLowerAt(css, i, "url(")) return true;
		if (c === 0x40 && matchesAsciiLowerAt(css, i, "@import")) return true;
		if (c === 0x73 && matchesAsciiLowerAt(css, i, "src(")) return true;
		if (c === 0x69 && matchesAsciiLowerAt(css, i, "image-set(")) return true;
	}
	return false;
}

function handleCss(
	type: "rewrite" | "unrewrite",
	css: string,
	context: ScramjetContext,
	meta?: URLMeta,
	kind: CssKind = "stylesheet",
) {
	return rewriteCssUrls(
		String(css),
		(url) => {
			// https://drafts.csswg.org/css-values-4/#local-urls - a URL whose
			// first character is `#` is a reference to an element in the
			// document that uses the style (an SVG gradient, clip path, mask,
			// filter or marker). It is never resolved against a base, so a
			// rewritten one is an external resource that never renders
			if (isFragmentOnly(url)) return url;

			return type === "rewrite"
				? rewriteUrl(url, context, meta!)
				: unrewriteUrl(url, context);
		},
		kind,
	);
}

// CSS Syntax Module Level 3 (https://drafts.csswg.org/css-syntax-3/#tokenization)

function isWhitespace(code: number): boolean {
	return (
		code === 0x20 ||
		code === 0x09 ||
		code === 0x0a ||
		code === 0x0d ||
		code === 0x0c
	);
}

function isNewline(code: number): boolean {
	return code === 0x0a || code === 0x0d || code === 0x0c;
}

function isDigit(code: number): boolean {
	return code >= 0x30 && code <= 0x39;
}

function hexValue(code: number): number {
	if (code >= 0x30 && code <= 0x39) return code - 0x30;
	if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
	if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
	return -1;
}

function isIdentStart(code: number): boolean {
	return (
		(code >= 0x41 && code <= 0x5a) ||
		(code >= 0x61 && code <= 0x7a) ||
		code === 0x5f ||
		code >= 0x80
	);
}

function isIdent(code: number): boolean {
	return isIdentStart(code) || isDigit(code) || code === 0x2d;
}

function isNonPrintable(code: number): boolean {
	return (
		(code >= 0x00 && code <= 0x08) ||
		code === 0x0b ||
		(code >= 0x0e && code <= 0x1f) ||
		code === 0x7f
	);
}

function isValidEscape(css: string, pos: number): boolean {
	if (pos >= css.length || String_charCodeAt(css, pos) !== 0x5c) return false;
	if (pos + 1 >= css.length) return true;
	return !isNewline(String_charCodeAt(css, pos + 1));
}

function wouldStartIdent(css: string, pos: number): boolean {
	if (pos >= css.length) return false;
	const c0 = String_charCodeAt(css, pos);
	if (c0 === 0x2d) {
		if (pos + 1 >= css.length) return false;
		const c1 = String_charCodeAt(css, pos + 1);
		return isIdentStart(c1) || c1 === 0x2d || isValidEscape(css, pos + 1);
	}
	if (isIdentStart(c0)) return true;
	if (c0 === 0x5c) return isValidEscape(css, pos);
	return false;
}

function wouldStartNumber(css: string, pos: number): boolean {
	if (pos >= css.length) return false;
	const c0 = String_charCodeAt(css, pos);
	if (c0 === 0x2b || c0 === 0x2d) {
		if (pos + 1 >= css.length) return false;
		const c1 = String_charCodeAt(css, pos + 1);
		if (isDigit(c1)) return true;
		return (
			c1 === 0x2e &&
			pos + 2 < css.length &&
			isDigit(String_charCodeAt(css, pos + 2))
		);
	}
	if (c0 === 0x2e) {
		return pos + 1 < css.length && isDigit(String_charCodeAt(css, pos + 1));
	}
	return isDigit(c0);
}

function consumeEscape(css: string, pos: number): [string, number] {
	let i = pos + 1;
	const len = css.length;
	if (i >= len) return ["\uFFFD", i];
	const firstHex = hexValue(String_charCodeAt(css, i));
	if (firstHex !== -1) {
		let value = firstHex;
		let count = 1;
		i++;
		while (i < len && count < 6) {
			const hv = hexValue(String_charCodeAt(css, i));
			if (hv === -1) break;
			value = value * 16 + hv;
			count++;
			i++;
		}
		if (i < len && isWhitespace(String_charCodeAt(css, i))) {
			if (
				String_charCodeAt(css, i) === 0x0d &&
				i + 1 < len &&
				String_charCodeAt(css, i + 1) === 0x0a
			) {
				i += 2;
			} else {
				i++;
			}
		}
		if (
			value === 0 ||
			value > 0x10ffff ||
			(value >= 0xd800 && value <= 0xdfff)
		) {
			return ["\uFFFD", i];
		}
		return [String_fromCodePoint(value), i];
	}
	const cp = String_codePointAt(css, i)!;
	return [String_fromCodePoint(cp), i + (cp > 0xffff ? 2 : 1)];
}

function consumeIdentSequence(
	css: string,
	pos: number,
): { lower: string; end: number } {
	let i = pos;
	const len = css.length;
	let lower = "";
	while (i < len) {
		const c = String_charCodeAt(css, i);
		if (isIdent(c)) {
			lower += String_fromCodePoint(asciiLower(c));
			i++;
		} else if (isValidEscape(css, i)) {
			const [ch, next] = consumeEscape(css, i);
			const cp = String_codePointAt(ch, 0)!;
			lower += cp >= 0x41 && cp <= 0x5a ? String_fromCodePoint(cp + 0x20) : ch;
			i = next;
		} else {
			break;
		}
	}
	return { lower, end: i };
}

function consumeNumber(css: string, pos: number): number {
	let i = pos;
	const len = css.length;
	if (i < len) {
		const c = String_charCodeAt(css, i);
		if (c === 0x2b || c === 0x2d) i++;
	}
	while (i < len && isDigit(String_charCodeAt(css, i))) i++;
	if (
		i + 1 < len &&
		String_charCodeAt(css, i) === 0x2e &&
		isDigit(String_charCodeAt(css, i + 1))
	) {
		i += 2;
		while (i < len && isDigit(String_charCodeAt(css, i))) i++;
	}
	if (i < len) {
		const e = String_charCodeAt(css, i);
		if (e === 0x45 || e === 0x65) {
			let j = i + 1;
			if (j < len) {
				const sign = String_charCodeAt(css, j);
				if (sign === 0x2b || sign === 0x2d) j++;
			}
			if (j < len && isDigit(String_charCodeAt(css, j))) {
				i = j + 1;
				while (i < len && isDigit(String_charCodeAt(css, i))) i++;
			}
		}
	}
	return i;
}

function consumeStringToken(
	css: string,
	pos: number,
): { value: string; end: number; bad: boolean; quote: string } {
	const quoteCode = String_charCodeAt(css, pos);
	const quote = quoteCode === 0x22 ? '"' : "'";
	let i = pos + 1;
	const len = css.length;
	let value = "";
	while (i < len) {
		const c = String_charCodeAt(css, i);
		if (c === quoteCode) {
			return { value, end: i + 1, bad: false, quote };
		}
		if (isNewline(c)) {
			return { value, end: i, bad: true, quote };
		}
		if (c === 0x5c) {
			if (i + 1 >= len) {
				i++;
				break;
			}
			const next = String_charCodeAt(css, i + 1);
			if (isNewline(next)) {
				i +=
					next === 0x0d && i + 2 < len && String_charCodeAt(css, i + 2) === 0x0a
						? 3
						: 2;
			} else {
				const [ch, nextPos] = consumeEscape(css, i);
				value += ch;
				i = nextPos;
			}
		} else {
			value += css[i];
			i++;
		}
	}
	return { value, end: i, bad: false, quote };
}

function consumeBadUrlRemnants(css: string, pos: number): number {
	let i = pos;
	const len = css.length;
	while (i < len) {
		const c = String_charCodeAt(css, i);
		if (c === 0x29) return i + 1;
		if (isValidEscape(css, i)) {
			const [, next] = consumeEscape(css, i);
			i = next;
		} else {
			i++;
		}
	}
	return i;
}

function consumeUrlToken(
	css: string,
	pos: number,
): { value: string; end: number; bad: boolean } {
	let i = pos;
	const len = css.length;
	let value = "";
	while (i < len) {
		const c = String_charCodeAt(css, i);
		if (c === 0x29) {
			return { value, end: i + 1, bad: false };
		}
		if (isWhitespace(c)) {
			while (i < len && isWhitespace(String_charCodeAt(css, i))) i++;
			if (i >= len) return { value, end: i, bad: false };
			if (String_charCodeAt(css, i) === 0x29) {
				return { value, end: i + 1, bad: false };
			}
			return { value: "", end: consumeBadUrlRemnants(css, i), bad: true };
		}
		if (c === 0x22 || c === 0x27 || c === 0x28 || isNonPrintable(c)) {
			return { value: "", end: consumeBadUrlRemnants(css, i + 1), bad: true };
		}
		if (c === 0x5c) {
			if (isValidEscape(css, i)) {
				const [ch, next] = consumeEscape(css, i);
				value += ch;
				i = next;
			} else {
				return {
					value: "",
					end: consumeBadUrlRemnants(css, i + 1),
					bad: true,
				};
			}
		} else {
			value += css[i];
			i++;
		}
	}
	return { value, end: i, bad: false };
}

function escapeCssString(value: string, quote: string): string {
	const quoteCode = String_charCodeAt(quote, 0);
	let out = "";
	for (let i = 0; i < value.length; i++) {
		const c = String_charCodeAt(value, i);
		if (c === 0x5c || c === quoteCode) {
			out += "\\" + value[i];
		} else if (c === 0x0a) {
			out += "\\a ";
		} else if (c === 0x0d) {
			out += "\\d ";
		} else if (c === 0x0c) {
			out += "\\c ";
		} else if (c === 0x00) {
			out += "\uFFFD";
		} else {
			out += value[i];
		}
	}
	return out;
}

function needsUrlQuoting(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const c = String_charCodeAt(value, i);
		if (
			isWhitespace(c) ||
			c === 0x22 ||
			c === 0x27 ||
			c === 0x28 ||
			c === 0x29 ||
			c === 0x5c ||
			isNonPrintable(c)
		) {
			return true;
		}
	}
	return false;
}

type ParenFrame = {
	name: string;
	kind: "url" | "import" | "skip";
	seenArg: boolean;
};

/**
 * Every URL in CSS, `url()` values, `src()`, `image-set()` strings and
 * `@import` targets, replaced with what `rewrite` returns for it: through the
 * embedder's `rewriteCssUrls` provider when one is registered, or Scramjet's
 * own CSS Syntax Level 3 tokenizer.
 */
export function rewriteCssUrls(
	source: string,
	rewrite: (url: string, kind?: "url" | "import") => string,
	kind: CssKind = "stylesheet",
): string {
	const provider = providers().rewriteCssUrls;
	if (provider) return provider(source, rewrite, kind);

	const css = String(source);
	if (!cssMayHoldUrl(css)) return css;

	const len = css.length;
	let out = "";
	let lastEmit = 0;
	let i = 0;
	let expectImportTarget = false;
	// `@namespace [prefix] ("uri" | url("uri"))` names an XML namespace, not a resource URL
	let inNamespaceRule = false;
	const parenStack: ParenFrame[] = [];

	const markCurrentFunctionArg = () => {
		if (parenStack.length > 0) {
			parenStack[parenStack.length - 1].seenArg = true;
		}
	};

	const emitReplacement = (start: number, end: number, replacement: string) => {
		if (start > lastEmit) out += String_slice(css, lastEmit, start);
		out += replacement;
		lastEmit = end;
	};

	while (i < len) {
		const c = String_charCodeAt(css, i);

		// Block comment
		if (c === 0x2f && i + 1 < len && String_charCodeAt(css, i + 1) === 0x2a) {
			i += 2;
			while (i < len) {
				if (
					String_charCodeAt(css, i) === 0x2a &&
					i + 1 < len &&
					String_charCodeAt(css, i + 1) === 0x2f
				) {
					i += 2;
					break;
				}
				i++;
			}
			continue;
		}

		// Whitespace
		if (isWhitespace(c)) {
			i++;
			while (i < len && isWhitespace(String_charCodeAt(css, i))) i++;
			continue;
		}

		// String token: double-quoted or single-quoted
		if (c === 0x22 || c === 0x27) {
			const start = i;
			const str = consumeStringToken(css, i);
			i = str.end;

			let urlKind: "url" | "import" | null = null;
			if (inNamespaceRule) {
				if (parenStack.length > 0) {
					const top = parenStack[parenStack.length - 1];
					if (top.name === "url" && !top.seenArg) top.seenArg = true;
				}
			} else if (expectImportTarget) {
				expectImportTarget = false;
				if (!str.bad) urlKind = "import";
			} else if (parenStack.length > 0) {
				const top = parenStack[parenStack.length - 1];
				if ((top.name === "url" || top.name === "src") && !top.seenArg) {
					top.seenArg = true;
					if (!str.bad && top.kind !== "skip") urlKind = top.kind;
				} else if (
					top.name === "image-set" ||
					top.name === "-webkit-image-set"
				) {
					if (!str.bad) urlKind = "url";
				}
			}

			if (urlKind !== null) {
				const trimmed = String_trim(str.value);
				if (trimmed.length > 0) {
					const encoded = rewrite(trimmed, urlKind);
					if (encoded !== str.value) {
						emitReplacement(
							start,
							str.end,
							str.quote + escapeCssString(encoded, str.quote) + str.quote,
						);
					}
				}
			}
			continue;
		}

		// At-keyword token: @ident
		if (c === 0x40) {
			expectImportTarget = false;
			inNamespaceRule = false;
			markCurrentFunctionArg();
			if (wouldStartIdent(css, i + 1)) {
				const ident = consumeIdentSequence(css, i + 1);
				i = ident.end;
				if (ident.lower === "import") {
					expectImportTarget = true;
				} else if (ident.lower === "namespace") {
					inNamespaceRule = true;
				}
			} else {
				i++;
			}
			continue;
		}

		// Hash token: #ident (so #url() is never tokenized as url())
		if (c === 0x23) {
			expectImportTarget = false;
			markCurrentFunctionArg();
			i++;
			if (
				i < len &&
				(isIdent(String_charCodeAt(css, i)) || isValidEscape(css, i))
			) {
				const ident = consumeIdentSequence(css, i);
				i = ident.end;
			}
			continue;
		}

		// Number / dimension / percentage token (so 10url( is a dimension, not url())
		if (wouldStartNumber(css, i)) {
			expectImportTarget = false;
			markCurrentFunctionArg();
			i = consumeNumber(css, i);
			if (wouldStartIdent(css, i)) {
				const unit = consumeIdentSequence(css, i);
				i = unit.end;
			} else if (i < len && String_charCodeAt(css, i) === 0x25) {
				i++;
			}
			continue;
		}

		// Ident-like token: <ident-token>, <function-token>, or <url-token>
		if (wouldStartIdent(css, i)) {
			const start = i;
			const ident = consumeIdentSequence(css, i);
			i = ident.end;

			if (i < len && String_charCodeAt(css, i) === 0x28) {
				const fnPrefixEnd = i + 1;
				i = fnPrefixEnd;

				if (ident.lower === "url") {
					const urlKind: "url" | "import" | "skip" = inNamespaceRule
						? "skip"
						: expectImportTarget
							? "import"
							: "url";
					expectImportTarget = false;
					markCurrentFunctionArg();

					let wsEnd = i;
					while (wsEnd < len && isWhitespace(String_charCodeAt(css, wsEnd))) {
						wsEnd++;
					}
					const nextChar = wsEnd < len ? String_charCodeAt(css, wsEnd) : -1;
					if (nextChar === 0x22 || nextChar === 0x27) {
						// Function token url() with quoted string argument
						Array_push(parenStack, {
							name: "url",
							kind: urlKind,
							seenArg: false,
						});
					} else {
						// Unquoted <url-token>
						const urlTok = consumeUrlToken(css, wsEnd);
						i = urlTok.end;
						if (urlKind !== "skip" && !urlTok.bad && urlTok.value.length > 0) {
							const encoded = rewrite(urlTok.value, urlKind);
							const fnPrefix = String_slice(css, start, fnPrefixEnd);
							const serialized = needsUrlQuoting(encoded)
								? fnPrefix + '"' + escapeCssString(encoded, '"') + '")'
								: fnPrefix + encoded + ")";
							emitReplacement(start, urlTok.end, serialized);
						}
					}
				} else {
					expectImportTarget = false;
					markCurrentFunctionArg();
					Array_push(parenStack, {
						name: ident.lower,
						kind: "url",
						seenArg: false,
					});
				}
			} else {
				expectImportTarget = false;
				markCurrentFunctionArg();
			}
			continue;
		}

		// Opening parenthesis
		if (c === 0x28) {
			expectImportTarget = false;
			markCurrentFunctionArg();
			Array_push(parenStack, { name: "", kind: "url", seenArg: false });
			i++;
			continue;
		}

		// Closing parenthesis
		if (c === 0x29) {
			expectImportTarget = false;
			if (parenStack.length > 0) Array_pop(parenStack);
			i++;
			continue;
		}

		// Any other delim / punctuation token
		if (c === 0x3b || c === 0x7b) inNamespaceRule = false;
		expectImportTarget = false;
		markCurrentFunctionArg();
		i++;
	}

	if (lastEmit === 0) return css;
	if (lastEmit < len) out += String_slice(css, lastEmit);
	return out;
}
