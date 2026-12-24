import { BareResponse } from "@mercuryworkshop/proxy-transports";
import {
	BodyType,
	ScramjetFetchHandler,
	ScramjetFetchParsed,
	ScramjetFetchRequest,
} from ".";
import {
	flagEnabled,
	isHtmlMimeType,
	isJavascriptMimeType,
	isXmlMimeType,
	parseMimeType,
	rewriteCss,
	rewriteHtml,
	rewriteJs,
	rewriteJsAsync,
	rewriteWorkers,
	ScramjetHeaders,
} from "@/shared";
import { sniffEncoding } from "@/shared/sniffEncoding";
import type { DocumentPolicy } from "@rewriters/policy";
import { documentReferrer } from "./headers";
import { isDocumentDestination } from "./util";
import {
	String_toLowerCase,
	TextDecoder_decode,
	_TextDecoder,
	_Uint8Array,
} from "@/shared/snapshot";

/**
 * Decode CSS bytes per CSS Syntax §3.2: BOM -> Content-Type charset ->
 * leading `@charset "..."` -> UTF-8.
 */
function decodeCssBytes(bytes: Uint8Array, contentType: string | null): string {
	// 1. BOM
	if (
		bytes.length >= 3 &&
		bytes[0] === 0xef &&
		bytes[1] === 0xbb &&
		bytes[2] === 0xbf
	) {
		return new _TextDecoder("utf-8").decode(bytes);
	}
	if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
		return new _TextDecoder("utf-16be").decode(bytes);
	}
	if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
		return new _TextDecoder("utf-16le").decode(bytes);
	}
	// 2. HTTP Content-Type charset parameter
	if (contentType) {
		const m = /;\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s]+))/i.exec(
			contentType,
		);
		const label = m && (m[1] || m[2] || m[3]);
		if (label) {
			try {
				return new _TextDecoder(label).decode(bytes);
			} catch {}
		}
	}
	// 3. Leading `@charset "<encoding>";` (must start at byte 0 per spec)
	if (bytes.length > 12 && bytes[0] === 0x40 /* '@' */) {
		const head = new _TextDecoder("ascii").decode(bytes.subarray(0, 64));
		const m = /^@charset "([^"]+)";/.exec(head);
		if (m) {
			try {
				return new _TextDecoder(m[1]).decode(bytes);
			} catch {}
		}
	}
	return TextDecoder_decode(bytes);
}

/**
 * Check leading bytes for well-known binary signatures that must never be
 * sniffed as HTML/XML.
 */
function hasBinarySignature(b: Uint8Array): boolean {
	if (
		b.length >= 5 &&
		b[0] === 0x25 &&
		b[1] === 0x50 &&
		b[2] === 0x44 &&
		b[3] === 0x46 &&
		b[4] === 0x2d
	)
		return true; // %PDF-
	if (
		b.length >= 4 &&
		b[0] === 0x00 &&
		b[1] === 0x61 &&
		b[2] === 0x73 &&
		b[3] === 0x6d
	)
		return true; // \0asm (WASM)
	if (
		b.length >= 8 &&
		b[0] === 0x89 &&
		b[1] === 0x50 &&
		b[2] === 0x4e &&
		b[3] === 0x47
	)
		return true; // PNG
	if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff)
		return true; // JPEG
	if (
		b.length >= 4 &&
		b[0] === 0x47 &&
		b[1] === 0x49 &&
		b[2] === 0x46 &&
		b[3] === 0x38
	)
		return true; // GIF8
	if (
		b.length >= 4 &&
		b[0] === 0x50 &&
		b[1] === 0x4b &&
		b[2] === 0x03 &&
		b[3] === 0x04
	)
		return true; // ZIP
	if (
		b.length >= 4 &&
		b[0] === 0x52 &&
		b[1] === 0x49 &&
		b[2] === 0x46 &&
		b[3] === 0x46
	)
		return true; // RIFF (WebP/WAV/AVI)
	return false;
}

/**
 * WHATWG MIME Sniffing §7.1 HTML / XML signature detection for responses with
 * missing or unparseable Content-Type on document-capable destinations.
 */
function sniffMarkupKind(bytes: Uint8Array): "html" | "xml" | null {
	if (hasBinarySignature(bytes)) return null;
	// Skip optional UTF-8 BOM and leading ASCII whitespace
	let i = 0;
	if (
		bytes.length >= 3 &&
		bytes[0] === 0xef &&
		bytes[1] === 0xbb &&
		bytes[2] === 0xbf
	) {
		i = 3;
	}
	const limit = bytes.length < 512 ? bytes.length : 512;
	while (
		i < limit &&
		(bytes[i] === 0x09 ||
			bytes[i] === 0x0a ||
			bytes[i] === 0x0c ||
			bytes[i] === 0x0d ||
			bytes[i] === 0x20)
	) {
		i++;
	}
	if (i >= limit || bytes[i] !== 0x3c /* '<' */) return null;
	const prefixEnd = i + 32 < bytes.length ? i + 32 : bytes.length;
	const prefix = String_toLowerCase(
		new _TextDecoder("latin1").decode(bytes.subarray(i, prefixEnd)),
	);
	if (prefix.startsWith("<?xml") || prefix.startsWith("<svg")) return "xml";
	if (
		/^<!doctype\s+html(?=[\s>])|^<(?:html|head|script|iframe|h1|div|font|table|a|style|title|b|body|br|p)(?=[\s/>])|^<!--/.test(
			prefix,
		)
	) {
		return "html";
	}
	return null;
}

/**
 * XML/SVG documents containing constructs that our non-namespace-aware XML
 * parser cannot safely rewrite (DOCTYPE internal subsets, XSLT stylesheets,
 * namespace-prefixed `<x:script>` tags, or realm mode) must fail closed with
 * `script-src 'none'` so no unhooked JS can execute on the proxy origin.
 */
function mustFailClosedXml(text: string, realm: boolean): boolean {
	if (realm) return true;
	// Restrict internal-subset detection to inside the DOCTYPE declaration itself,
	// allowing quoted `>` inside PUBLIC/SYSTEM literals before `[`.
	if (/<!doctype(?:[^>"'[]|"[^"]*"|'[^']*')*\[/i.test(text)) return true;
	if (/<\?xml-stylesheet\b/i.test(text)) return true;
	// Fail closed on any namespace-prefixed element (including non-ASCII XML
	// name characters) or any non-`xlink` prefixed `:href` attribute, because
	// the non-namespace-aware XML rewriter compares full tag names and only
	// rewrites `href` and literal `xlink:href`.
	if (/<\s*[^\s/>"'=!?][^>\s/]*:[^\s/>]+/.test(text)) return true;
	if (/\s(?!xlink:href\s*=)[^\s/>"'=]+:[hH][rR][eE][fF](?=\s*=)/.test(text)) {
		return true;
	}
	return false;
}

export async function rewriteBody(
	handler: ScramjetFetchHandler,
	request: ScramjetFetchRequest,
	parsed: ScramjetFetchParsed,
	response: BareResponse,
	policy?: DocumentPolicy,
	responseHeaders?: ScramjetHeaders,
): Promise<BodyType> {
	// Use native `rawDestination` for document-capable environments (`document`,
	// `iframe`, `frame`, `object`, `embed`) so a `fetch("…?$dest=object")` call
	// can never promote into a document bootstrap carrying cookies.
	if (isDocumentDestination(request.rawDestination)) {
		const ct = response.headers.get("content-type") ?? "";
		const parsedMime = ct ? parseMimeType(ct) : null;
		const realm = flagEnabled("realmExecution", handler.context);

		if (parsedMime && isHtmlMimeType(parsedMime)) {
			const buf = await response.arrayBuffer();
			const bytes = new _Uint8Array(buf);
			const encoding = sniffEncoding(bytes, ct);
			const htmlContent = new _TextDecoder(encoding).decode(bytes);
			responseHeaders?.set("content-type", "text/html; charset=utf-8");
			responseHeaders?.set("x-content-type-options", "nosniff");

			return rewriteHtml(htmlContent, handler.context, parsed.meta, {
				loadScripts: true,
				inline: true,
				source: parsed.url.href,
				headers: response.rawHeaders,
				referrer: documentReferrer(parsed),
				...(policy ? { policy } : {}),
			});
		}

		if (parsedMime && isXmlMimeType(parsedMime)) {
			const buf = await response.arrayBuffer();
			const bytes = new _Uint8Array(buf);
			const encoding = sniffEncoding(bytes, ct);
			const xmlContent = new _TextDecoder(encoding).decode(bytes);
			responseHeaders?.set("x-content-type-options", "nosniff");

			if (mustFailClosedXml(xmlContent, realm)) {
				responseHeaders?.set(
					"content-security-policy",
					"script-src 'none'; object-src 'none'",
				);
				return buf;
			}

			// Strip leading XML declaration's non-UTF-8 encoding if any; output is UTF-8
			responseHeaders?.set(
				"content-type",
				`${parsedMime.essence}; charset=utf-8`,
			);
			return rewriteHtml(xmlContent, handler.context, parsed.meta, {
				loadScripts: true,
				inline: true,
				xmlMode: true,
				source: parsed.url.href,
				headers: response.rawHeaders,
				referrer: documentReferrer(parsed),
			});
		}

		// Multipart responses (such as multipart/x-mixed-replace with HTML parts
		// on Gecko) cannot be safely rewritten part-by-part; fail closed.
		if (parsedMime && parsedMime.type === "multipart") {
			responseHeaders?.set("x-content-type-options", "nosniff");
			responseHeaders?.set(
				"content-security-policy",
				"script-src 'none'; object-src 'none'",
			);
			return response.body;
		}

		// Missing, invalid, or browser-sniffable unknown Content-Type: sniff per
		// WHATWG MIME sniffing so unlabelled/unknown HTML/XML cannot execute
		// unhooked, while PDFs/binaries pass through with nosniff.
		const unknownMime =
			!parsedMime ||
			parsedMime.essence === "unknown/unknown" ||
			parsedMime.essence === "application/unknown" ||
			parsedMime.essence === "*/*";
		if (unknownMime) {
			const buf = await response.arrayBuffer();
			const bytes = new _Uint8Array(buf);
			const sniffed = sniffMarkupKind(bytes);
			if (sniffed === "html") {
				const encoding = sniffEncoding(bytes, null);
				const htmlContent = new _TextDecoder(encoding).decode(bytes);
				responseHeaders?.set("content-type", "text/html; charset=utf-8");
				responseHeaders?.set("x-content-type-options", "nosniff");
				return rewriteHtml(htmlContent, handler.context, parsed.meta, {
					loadScripts: true,
					inline: true,
					source: parsed.url.href,
					headers: response.rawHeaders,
					referrer: documentReferrer(parsed),
					...(policy ? { policy } : {}),
				});
			}
			if (sniffed === "xml") {
				responseHeaders?.set("x-content-type-options", "nosniff");
				responseHeaders?.set(
					"content-security-policy",
					"script-src 'none'; object-src 'none'",
				);
				return buf;
			}
			if (!hasBinarySignature(bytes)) {
				// Prevent browser from sniffing unknown unlabelled text as HTML
				responseHeaders?.set("content-type", "text/plain; charset=utf-8");
			}
			responseHeaders?.set("x-content-type-options", "nosniff");
			return buf;
		}

		responseHeaders?.set("x-content-type-options", "nosniff");
		return response.body;
	}

	switch (parsed.destination) {
		case "script": {
			// do not attempt to rewrite a 404 response
			if (response.ok) {
				const ct = response.headers.get("content-type");
				const realm = flagEnabled("realmExecution", handler.context);
				// don't rewrite invalid module scripts when the server declares a non-JS type.
				// A realm never does this: the type the url was tagged with is what the page
				// asked for when it set src, and the element can be made a classic script
				// afterwards. The browser then runs the body whatever its type, so the body
				// has to be a stub. A module load of it is still refused for the type
				if (!realm && parsed.isModule && ct && !isJavascriptMimeType(ct)) {
					return response.body;
				}

				let rewritten = await rewriteJsAsync(
					new _Uint8Array(await response.arrayBuffer()),
					response.url,
					handler.context,
					parsed.meta,
					parsed.isModule,
				);

				if (!realm && flagEnabled("debugSourceURL", handler.context)) {
					if (typeof rewritten !== "string") {
						rewritten = TextDecoder_decode(rewritten);
					}
					rewritten += `\n//# sourceURL=${parsed.url.href}`;
				}

				return rewritten as unknown as ArrayBuffer;
			}
			return response.body;
		}
		case "style": {
			const buf = await response.arrayBuffer();
			const cssText = decodeCssBytes(
				new _Uint8Array(buf),
				response.headers.get("content-type"),
			);
			responseHeaders?.set("content-type", "text/css; charset=utf-8");
			return rewriteCss(cssText, handler.context, parsed.meta);
		}
		case "sharedworker":
		case "worker": {
			if (!response.ok) return response.body;
			const isRealWorkerDest =
				request.rawDestination === "worker" ||
				request.rawDestination === "sharedworker";
			return rewriteWorkers(
				new _Uint8Array(await response.arrayBuffer()),
				response.url,
				handler.context,
				parsed.meta,
				parsed.isModule,
				{
					coep: response.headers.get("cross-origin-embedder-policy"),
					includeCookies: isRealWorkerDest,
				},
			);
		}
		default:
			return response.body;
	}
}
