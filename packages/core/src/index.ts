// NOTE: this is the entrypoint for scramjet.bundle.js
// as such it exports everything in scramjet
// the entry point for scramjet.all.js (what most sites wil use) is entry.ts

import "./global.d";
import { atob, _Uint8Array } from "@/shared/snapshot";
import { setWasm } from "@rewriters/wasm";
import { rewriteJs } from "@rewriters/js";
import { registerProviders } from "@/shared/providers";
import { defaultRegistrableDomain } from "@/shared/domain";
import { parseDomain, ParseResultType, Validation } from "parse-domain";
import { ScramjetVersionInfo } from "./types";

declare const VERSION: string;
declare const COMMITHASH: string;
declare const BUILDDATE: string;
export const versionInfo: ScramjetVersionInfo = {
	version: VERSION,
	build: COMMITHASH,
	date: BUILDDATE,
};

export { defaultConfig, defaultConfigDev } from "./config";
export { realmDocumentEventType } from "@rewriters/realm";

// the full builds rewrite script text met inside HTML and URLs with the wasm
// rewriter; a runtime built without it leaves script text as it is
registerProviders({
	rewriteJs: (js, url, context, meta, isModule, functionBody, handlerPrelude) =>
		rewriteJs(
			js,
			url,
			context,
			meta,
			isModule,
			undefined,
			handlerPrelude ?? "",
			functionBody ?? false,
		),
	registrableDomain: (hostname) => {
		const lower = hostname.toLowerCase();
		if (lower === "localhost" || lower.endsWith(".localhost")) {
			return "localhost";
		}
		const res = parseDomain(lower, { validation: Validation.Lax });
		if (res.type === ParseResultType.Listed) {
			if (res.domain) {
				return `${res.domain}.${res.topLevelDomains.join(".")}`;
			}
			return res.topLevelDomains.join(".");
		}
		if (res.type === ParseResultType.Ip) {
			return lower;
		}
		if (res.type === ParseResultType.Reserved) {
			// Treat test/reserved namespaces (e.g. a.example.test / b.example.test)
			// under last-two-labels so same-site test domains match browser behavior.
			const labels = res.labels;
			return labels.length > 2 ? labels.slice(-2).join(".") : lower;
		}
		return defaultRegistrableDomain(lower);
	},
	isPublicSuffix: (domain) => {
		const lower = domain.toLowerCase();
		if (!lower || lower === "localhost") return false;
		const res = parseDomain(lower, { validation: Validation.Lax });
		if (res.type === ParseResultType.Listed) {
			return !res.domain;
		}
		return false;
	},
});

declare const REWRITERWASM: string | undefined;
// bundled build will have the wasm binary inlined as a base64 string
if (REWRITERWASM) {
	setWasm(_Uint8Array.from(atob(REWRITERWASM), (c) => c.charCodeAt(0)));
}

export * from "./symbols";
export * from "./types";
export * from "./Tap";
export * from "./shared";
export * from "./fetch";
// embedders that answer a fetch hook with a response of their own build it with this
export { BareResponse } from "@mercuryworkshop/proxy-transports";
// worker bootstraps reuse RemoteTransport + DeferredPortSink without pulling in window-only inject.ts
export { DeferredPortSink, RemoteTransport } from "@mercuryworkshop/rpc";
export * from "./client";

export {
	identityName,
	keyedBuild,
	internalAttributePrefix,
	injectedAttribute,
	runtimeNamespace,
	controllerNamespace,
	wasmNamespace,
	messageFields,
	runtimeIdentity,
} from "./runtime-identity";
export { IDENTITY_NAMES, type IdentityName } from "./runtime-identity-names";
