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
	rewriteCss,
	rewriteHtml,
	rewriteJs,
	rewriteWorkers,
} from "@/shared";
import { sniffEncoding } from "@/shared/sniffEncoding";
import type { DocumentPolicy } from "@rewriters/policy";
import { documentReferrer } from "./headers";
import {
	TextDecoder_decode,
	_TextDecoder,
	_Uint8Array,
} from "@/shared/snapshot";

export async function rewriteBody(
	handler: ScramjetFetchHandler,
	request: ScramjetFetchRequest,
	parsed: ScramjetFetchParsed,
	response: BareResponse,
	policy?: DocumentPolicy,
): Promise<BodyType> {
	switch (parsed.destination) {
		case "iframe":
		case "document":
			if (isHtmlMimeType(response.headers.get("content-type") ?? "")) {
				const buf = await response.arrayBuffer();
				const bytes = new _Uint8Array(buf);
				const encoding = sniffEncoding(
					bytes,
					response.headers.get("content-type"),
				);
				const htmlContent = new _TextDecoder(encoding).decode(bytes);

				return rewriteHtml(htmlContent, handler.context, parsed.meta, {
					loadScripts: true,
					inline: true,
					source: parsed.url.href,
					headers: response.rawHeaders,
					referrer: documentReferrer(parsed),
					...(policy ? { policy } : {}),
				});
			} else {
				return response.body;
			}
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

				let rewritten = rewriteJs(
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
		case "style":
			return rewriteCss(await response.text(), handler.context, parsed.meta);
		case "sharedworker":
		case "worker": {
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
