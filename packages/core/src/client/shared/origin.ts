import { GlobalScope, ScramjetClient } from "@client/index";
import { Type } from "@client/webidl";
import {
	Navigator_userAgentData,
	Object_defineProperty,
	Object_getOwnPropertyDescriptor,
	String_indexOf,
	String_split,
	String_toLowerCase,
	String_trim,
} from "@/shared/snapshot";

function headerDirective(value: string | null | undefined): string {
	if (!value) return "";

	return String_toLowerCase(String_trim(String_split(value, ";")[0] ?? ""));
}

function hasIsolatingCoop(client: ScramjetClient): boolean {
	const coop = headerDirective(
		client.initHeaders?.get("cross-origin-opener-policy"),
	);

	return coop === "same-origin" || coop === "same-origin-plus-coep";
}

function engineSupportsCredentialless(client: ScramjetClient): boolean {
	// Chromium supports COEP: credentialless (and exposes userAgentData).
	if (Navigator_userAgentData !== undefined) return true;
	// Gecko/Firefox supports COEP: credentialless; Safari/WebKit does not.
	try {
		const nav = new client.native.window(client.global).navigator;
		const ua =
			"window" in client.global
				? new client.native.Navigator(nav).userAgent
				: new client.native.WorkerNavigator(nav).userAgent;
		if (
			typeof ua === "string" &&
			String_indexOf(ua, "Gecko/") !== -1 &&
			String_indexOf(ua, "like Gecko") === -1
		) {
			return true;
		}
	} catch {
		// fall through
	}
	return false;
}

function hasIsolatingCoep(client: ScramjetClient): boolean {
	const coep = headerDirective(
		client.initHeaders?.get("cross-origin-embedder-policy"),
	);

	if (coep === "require-corp") return true;
	if (coep === "credentialless") return engineSupportsCredentialless(client);
	return false;
}

function computeVirtualCrossOriginIsolated(
	client: ScramjetClient,
	nativeCoi: boolean,
): boolean {
	if (!nativeCoi) return false;

	if ("window" in client.global) {
		const nWin = new client.native.window(client.global);
		const doc = nWin.document;
		const docUrl = doc ? new client.native.Document(doc).URL : "";
		const isBlankLike =
			docUrl === "about:blank" ||
			docUrl === "about:srcdoc" ||
			client.url.protocol === "blob:";
		const parentWin =
			nWin.parent !== client.global ? (nWin.parent as unknown as Self) : null;
		const parentClient = parentWin ? client.box.globals.get(parentWin) : null;

		if (parentClient && parentClient !== client) {
			if (!parentClient.virtualCrossOriginIsolated) return false;
			if (isBlankLike || !client.initHeaders) {
				// Inherited blank/srcdoc/blob frames keep parent isolation; opaque data: frames do not
				return client.siteOrigin !== null && client.siteOrigin !== "null";
			}

			return hasIsolatingCoep(client);
		}

		if (isBlankLike && !client.initHeaders) {
			const openerWin = nWin.opener as unknown as Self | null;
			const openerClient = openerWin ? client.box.globals.get(openerWin) : null;
			if (openerClient && openerClient !== client) {
				return openerClient.virtualCrossOriginIsolated;
			}

			return false;
		}

		return hasIsolatingCoop(client) && hasIsolatingCoep(client);
	}

	// Worker realm:
	// - Dedicated workers require an isolated creator (`client.creatorCoi`, stamped
	//   via our fixed-length Worker `name` prefix) and never isolate `data:` workers.
	//   `blob:` workers inherit their creator's policy container; HTTP(S) workers
	//   also require an isolating upstream COEP header.
	// - Shared workers are never named with our prefix and depend solely on their
	//   own HTTP(S) response COEP header.
	const scheme = client.url.protocol;
	if (scheme === "data:") return false;
	if ("DedicatedWorkerGlobalScope" in client.global) {
		if (!client.creatorCoi) return false;
		if (scheme === "blob:") return true;

		return hasIsolatingCoep(client);
	}
	if (scheme === "blob:") return false;

	return hasIsolatingCoep(client);
}

export default function (client: ScramjetClient, self: Self) {
	const nativeCoi = !!("window" in self
		? new client.native.window(self).crossOriginIsolated
		: (self as unknown as { crossOriginIsolated?: boolean })
				.crossOriginIsolated);
	const nativeSabDesc = Object_getOwnPropertyDescriptor(
		self,
		"SharedArrayBuffer",
	);

	const applyCrossOriginIsolated = () => {
		const virtualCoi = computeVirtualCrossOriginIsolated(client, nativeCoi);
		client.virtualCrossOriginIsolated = virtualCoi;
		if (!nativeCoi || !nativeSabDesc || !nativeSabDesc.configurable) return;
		if (!virtualCoi) {
			delete (self as unknown as Record<string, unknown>).SharedArrayBuffer;
		} else if (!("SharedArrayBuffer" in self)) {
			Object_defineProperty(self, "SharedArrayBuffer", nativeSabDesc);
		}
	};

	client.syncCrossOriginIsolated = applyCrossOriginIsolated;
	applyCrossOriginIsolated();

	// https://html.spec.whatwg.org/multipage/webappapis.html#dom-origin
	client.Intercept(
		class extends GlobalScope {
			/**
			 * This is [Replacable] - do NOT define a setter, the browser will handle it for us
			 */
			@Type("USVString")
			static get origin(): string {
				void new client.native.window(this).origin;

				// have to specifically give the string "null"
				// https://html.spec.whatwg.org/multipage/webappapis.html#dom-origin
				return client.siteOrigin ?? "null";
			}
		},
	);

	if (nativeCoi) {
		client.Intercept(
			class extends GlobalScope {
				@Type("boolean")
				static get crossOriginIsolated(): boolean {
					void new client.native.window(this).crossOriginIsolated;

					return client.virtualCrossOriginIsolated;
				}
			},
		);
	}
}
