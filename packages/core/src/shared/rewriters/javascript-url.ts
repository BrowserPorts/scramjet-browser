import {
	String_charCodeAt,
	String_slice,
	String_toLowerCase,
} from "@/shared/snapshot";

/**
 * The URL as the URL parser first reads it: leading control characters and spaces are
 * dropped, and tabs and newlines are removed wherever they are. The scheme check and the
 * script a `javascript:` URL runs both come from this text.
 */
export function parserReadableUrl(url: string): string {
	let start = 0;
	while (start < url.length && String_charCodeAt(url, start) <= 0x20) {
		start++;
	}
	let out = "";
	let segmentStart = start;
	for (let i = start; i < url.length; i++) {
		const c = String_charCodeAt(url, i);
		if (c === 0x09 || c === 0x0a || c === 0x0d) {
			if (i > segmentStart) out += String_slice(url, segmentStart, i);
			segmentStart = i + 1;
		}
	}
	if (segmentStart === start) {
		return start === 0 ? url : String_slice(url, start);
	}
	if (segmentStart < url.length) out += String_slice(url, segmentStart);
	return out;
}

/** Whether a browser would take this string for a `javascript:` URL, whatever its case or spacing */
export function isJavascriptUrl(url: string): boolean {
	const readable = parserReadableUrl(url);
	return (
		readable.length >= "javascript:".length &&
		String_toLowerCase(String_slice(readable, 0, "javascript:".length)) ===
			"javascript:"
	);
}
