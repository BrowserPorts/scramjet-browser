import {
	BareRequestInit,
	BareResponse,
	RawHeaders,
} from "@mercuryworkshop/proxy-transports";
import {
	BodyType,
	ScramjetFetchHandler,
	ScramjetFetchParsed,
	ScramjetFetchRequest,
	ScramjetFetchResponse,
} from ".";
import { rewriteUrl, unrewriteBlob, unrewriteUrl } from "@rewriters/url";
import {
	QP,
	type QueryParamKey,
	parseQueryParams,
	parseRequest,
} from "./parse";
import { flagEnabled, ScramjetHeaders } from "@/shared";
import {
	createDocumentPolicy,
	type DocumentPolicy,
	handlerHash,
	policyHeaderFor,
} from "@rewriters/policy";
import { createRealmHandlerStub } from "@rewriters/realm";
import { isDocument, isRedirect, normalizeContentType } from "./util";
import { rewriteBody } from "./body";
import { Tap } from "@/Tap";
import {
	computeFetchMode,
	computeFetchSite,
	determineReferrer,
	resolveFetchInitiatorUrl,
	rewriteRequestHeaders,
	attachCarriedHeaders,
	rewriteResponseHeaders,
	shouldSendCredentials,
	worstFetchSite,
} from "./headers";
import { isSchemefulSameSite } from "@/shared/domain";
import {
	Error,
	Object_keys,
	String_startsWith,
	TypeError,
	_URL,
} from "@/shared/snapshot";
import {
	acceptClientHints,
	hintsReachable,
	isTopLevelNavigation,
	needsCriticalRestart,
	readyClientHints,
} from "./clienthints";

/**
 * In realm mode each document response gets a content security policy of its
 * own, and the nonce in it goes on the scripts the rewritten markup keeps. The
 * browser then refuses any script the rewriter did not account for, whatever it
 * misread.
 */
function realmDocumentPolicy(
	handler: ScramjetFetchHandler,
	parsed: ScramjetFetchParsed,
): DocumentPolicy | undefined {
	if (!flagEnabled("realmExecution", handler.context)) {
		return undefined;
	}
	if (!isDocument(parsed)) return undefined;
	const eventType = handler.context.config.realm?.eventType;
	if (typeof eventType !== "string" || eventType === "") {
		throw new Error(
			"realmExecution is on but the config names no realm event type",
		);
	}
	const policy = createDocumentPolicy();
	// Every event handler stub is this one text, so one hash admits the page's handlers,
	// including the ones it creates after this response was sent
	policy.handlerHashes.add(handlerHash(createRealmHandlerStub(eventType)));
	return policy;
}

/** Sets the realm mode policy on a response that can hold script, replacing the page's own */
function applyDocumentPolicy(
	handler: ScramjetFetchHandler,
	parsed: ScramjetFetchParsed,
	headers: ScramjetHeaders,
	policy: DocumentPolicy | undefined,
) {
	if (!flagEnabled("realmExecution", handler.context)) return;
	const header = policyHeaderFor(parsed.destination, policy);
	if (header === null) return;
	// Preserve a fail-closed `script-src 'none'` policy installed by `body.ts`
	// for unrewritable XML/SVG documents instead of relaxing it with a nonce.
	if (
		headers.get("Content-Security-Policy") !==
		"script-src 'none'; object-src 'none'"
	) {
		headers.set("Content-Security-Policy", header);
	}
	// The nonce in the header is this response's own, so no cache may hand it to another visitor,
	// and a document that holds a realm cannot be restored from the back-forward cache
	headers.set("Cache-Control", "private, no-store");
}

function isCrossOriginRequest(
	request: ScramjetFetchRequest,
	parsed: ScramjetFetchParsed,
	handler: ScramjetFetchHandler,
): { crossOrigin: boolean; initiator: URL | undefined } {
	const initiator = resolveFetchInitiatorUrl(request, parsed, handler);
	const crossOrigin =
		parsed.opaqueInitiator ||
		parsed.redirectTainted ||
		(!!initiator &&
			(initiator.origin === "null" || initiator.origin !== parsed.url.origin));
	return { crossOrigin, initiator };
}

function passesCorsCheck(
	request: ScramjetFetchRequest,
	parsed: ScramjetFetchParsed,
	handler: ScramjetFetchHandler,
	rawHeaders: RawHeaders,
): boolean {
	if (request.rawDestination !== "") return true;
	const mode = computeFetchMode(request, parsed);
	if (mode !== "cors" && mode !== "same-origin") return true;
	const { crossOrigin, initiator } = isCrossOriginRequest(
		request,
		parsed,
		handler,
	);
	if (!crossOrigin) return true;
	if (mode === "same-origin") return false;

	const originValue =
		parsed.redirectTainted ||
		parsed.opaqueInitiator ||
		!initiator ||
		initiator.origin === "null"
			? "null"
			: initiator.origin;

	const acaoValues: string[] = [];
	const acacValues: string[] = [];
	for (let i = 0; i < rawHeaders.length; i++) {
		const k = rawHeaders[i][0].toLowerCase();
		if (k === "access-control-allow-origin") {
			acaoValues[acaoValues.length] = rawHeaders[i][1].trim();
		} else if (k === "access-control-allow-credentials") {
			acacValues[acacValues.length] = rawHeaders[i][1].trim();
		}
	}

	if (acaoValues.length !== 1) return false;
	const acao = acaoValues[0];
	const includeCreds = shouldSendCredentials(request, parsed, initiator);

	if (acao === "*") {
		return !includeCreds;
	}
	if (acao !== originValue) {
		return false;
	}
	if (includeCreds) {
		return acacValues.length === 1 && acacValues[0] === "true";
	}
	return true;
}

export async function doHandleFetch(
	handler: ScramjetFetchHandler,
	request: ScramjetFetchRequest,
): Promise<ScramjetFetchResponse> {
	const parsed = parseRequest(request, handler);
	parsed.referrer = determineReferrer(handler, request, parsed);

	if (isBlobOrDataUrl(parsed.url)) {
		return handleBlobOrDataUrlFetch(handler, request, parsed);
	}

	const interceptCtx: typeof handler.hooks.fetch.intercept.context = {
		request,
		parsed,
	};
	const interceptProps: typeof handler.hooks.fetch.intercept.props = {};
	await Tap.dispatch(
		handler.hooks.fetch.intercept,
		interceptCtx,
		interceptProps,
	);
	if (interceptProps.response) {
		return interceptProps.response;
	}

	if (parsed.hadExtraParams && isDocument(parsed)) {
		// the same navigation over again, with the form's fields folded into the
		// URL. its parameters are the ones it came with, not ones worked out
		// from this document, which is only the destination; and the browser
		// follows it with the referrer it sent here, which this hop has already
		// made sense of and the next could not - the fields took the place of
		// whatever the page stamped on the form's URL
		const location = new _URL(
			rewriteUrl(parsed.url, handler.context, parsed.meta),
		);
		location.search = "";
		const { params } = parseQueryParams(request.rawUrl.searchParams);
		for (const key of Object_keys(params) as QueryParamKey[]) {
			location.searchParams.set(QP[key], params[key]!);
		}
		location.searchParams.set(QP.referrerSource, parsed.referrer ?? "");

		if (location.href !== request.rawUrl.href) {
			const responseHeaders = new ScramjetHeaders();
			responseHeaders.set("location", location.href);
			return {
				body: "",
				headers: responseHeaders,
				status: 307,
				statusText: "Temporary Redirect",
			};
		}
	}

	// Before the headers are composed, not after: a hint that is not resolved
	// yet is a hint that silently does not get sent, on whichever request
	// happens to be first -- which on a challenge page is the one that decides
	// what the rest of the journey looks like.
	await readyClientHints();
	let newheaders = await rewriteRequestHeaders(request, handler, parsed);

	let responseBody: BodyType;
	let response = await doNetworkFetch(handler, request, parsed, newheaders);

	// Only a top-level navigation's `Accept-CH` is kept, and only one fetched
	// with GET or HEAD is restarted over `Critical-CH` - Chrome restarts
	// nothing else, and a body could not be sent again anyway: its stream has
	// been read. Once, and only once: the server is saying it cannot act on
	// the request it was given, so the response is dropped and the request
	// reissued with the hints it named. A Cloudflare managed challenge answers
	// its first navigation this way.
	if (isTopLevelNavigation(parsed) && hintsReachable(parsed.url)) {
		const first = ScramjetHeaders.fromRawHeaders(response.rawHeaders);
		acceptClientHints(handler.context.cookieJar, parsed.url, first);
		if (
			(request.method === "GET" || request.method === "HEAD") &&
			needsCriticalRestart(first, newheaders)
		) {
			// what the dropped response set is sent with its retry
			await handleCookies(
				handler,
				request,
				parsed,
				response.rawHeaders,
				response.status,
			);
			newheaders = await rewriteRequestHeaders(request, handler, parsed);
			response = await doNetworkFetch(handler, request, parsed, newheaders);
			acceptClientHints(
				handler.context.cookieJar,
				parsed.url,
				ScramjetHeaders.fromRawHeaders(response.rawHeaders),
			);
		}
	}

	// set-cookie needs to take the raw headers. after this, we can flatten the headers into a ScramjetHeaders object
	await handleCookies(
		handler,
		request,
		parsed,
		response.rawHeaders,
		response.status,
	);

	// Enforce Fetch CORS response readability for cross-origin CORS requests so
	// a proxied page cannot read cross-origin bodies (especially credentialed
	// ones) without an explicit Access-Control-Allow-Origin opt-in.
	if (!passesCorsCheck(request, parsed, handler, response.rawHeaders)) {
		throw new TypeError("Failed to fetch (CORS check failed)");
	}

	const responseHeaders = await rewriteResponseHeaders(
		handler,
		request,
		parsed,
		response.rawHeaders,
	);

	const rawLocation = responseHeaders.get("location");
	const hasUsableRedirect =
		isRedirect(response) &&
		rawLocation !== null &&
		rawLocation !== "" &&
		_URL.canParse(rawLocation);

	// Enforce cross-origin `no-cors` response opacity server-side for non-redirect
	// empty-destination requests (no `$dest` subresource stamp) so redirected
	// `no-cors` fetches and beacons still follow redirects and process cookies,
	// while the final cross-origin body and headers are never exposed.
	if (
		!hasUsableRedirect &&
		request.rawDestination === "" &&
		parsed.destination === "" &&
		computeFetchMode(request, parsed) === "no-cors" &&
		isCrossOriginRequest(request, parsed, handler).crossOrigin
	) {
		return {
			body: "",
			headers: new ScramjetHeaders(),
			status: 200,
			statusText: "",
		};
	}

	if (hasUsableRedirect) {
		const location = new _URL(rawLocation);

		if (String_startsWith(location.href, handler.context.prefix.href)) {
			// the initiator never changes through a redirect chain, and is handed on
			// as `$io` for the hops where the browser no longer says who it was
			const initiatorOriginUrl = resolveFetchInitiatorUrl(
				request,
				parsed,
				handler,
			);

			// Cross-site redirect poisoning (SameSite): if this hop was cross-site, or a
			// previous hop already was, propagate the flag so the final destination
			// enforces cross-site SameSite restrictions.
			const crossSiteRedirect =
				parsed.crossSiteRedirect ||
				(!!initiatorOriginUrl &&
					!isSchemefulSameSite(initiatorOriginUrl, parsed.url));

			// Fetch spec tainted-origin flag: set when a cross-origin request
			// redirects to yet another origin (initiator != current && next != current).
			let nextTargetOrigin: string | null = null;
			try {
				const strippedNext = new _URL(location.href);
				strippedNext.search = "";
				strippedNext.hash = "";
				nextTargetOrigin = new _URL(unrewriteUrl(strippedNext, handler.context))
					.origin;
			} catch {
				nextTargetOrigin = null;
			}
			const redirectTainted =
				parsed.redirectTainted ||
				(!!initiatorOriginUrl &&
					initiatorOriginUrl.origin !== parsed.url.origin &&
					nextTargetOrigin !== null &&
					nextTargetOrigin !== parsed.url.origin);

			// Sec-Fetch-Site chain state: combine the worst classification seen so
			// far with the relation between the initiator and *this* hop's URL.
			// Once "cross-site" appears, it sticks for the rest of the chain.
			let propagatedFetchSite: "same-site" | "cross-site" | undefined;
			if (initiatorOriginUrl) {
				const hopSite = computeFetchSite(initiatorOriginUrl, parsed.url);
				const propagated = parsed.fetchSiteState
					? worstFetchSite(parsed.fetchSiteState, hopSite)
					: hopSite;
				if (propagated !== "same-origin" && propagated !== "none") {
					propagatedFetchSite = propagated;
				}
			}

			// the browser follows the redirect with the whole referrer, since in the
			// proxy's URL space it has not left the origin. hand on the one this hop
			// actually sent, which is all the next hop may start from
			location.searchParams.set(QP.referrerSource, parsed.referrer ?? "");
			if (isDocument(parsed)) {
				location.searchParams.set(
					QP.referrerPolicy,
					parsed.initialReferrerPolicy ?? request.rawReferrerPolicy ?? "",
				);
			}
			if (crossSiteRedirect)
				location.searchParams.set(QP.crossSiteRedirect, "1");
			if (redirectTainted) location.searchParams.set(QP.redirectTainted, "1");
			if (parsed.opaqueInitiator)
				location.searchParams.set(QP.opaqueInitiator, "1");
			if (parsed.fetchMode)
				location.searchParams.set(QP.mode, parsed.fetchMode);
			if (parsed.fetchCredentials)
				location.searchParams.set(QP.credentials, parsed.fetchCredentials);

			if (propagatedFetchSite)
				location.searchParams.set(QP.fetchSite, propagatedFetchSite);
			if (initiatorOriginUrl)
				location.searchParams.set(
					QP.initiatorOrigin,
					initiatorOriginUrl.origin,
				);
			if (parsed.isModule) location.searchParams.set(QP.isModule, "module");
			// a frame is still a frame after its redirect
			if (parsed.isIframe) location.searchParams.set(QP.isIframe, "1");

			responseHeaders.set("location", location.href);
		}
	}

	const documentPolicy = realmDocumentPolicy(handler, parsed);
	if (response.body && !hasUsableRedirect) {
		responseBody = await rewriteBody(
			handler,
			request,
			parsed,
			response,
			documentPolicy,
			responseHeaders,
		);

		// After rewriting HTML, the body is a JS string which will be encoded as
		// UTF-8 by the Response constructor. Normalize the Content-Type charset so
		// the browser doesn't try to decode UTF-8 bytes with the original encoding.
		normalizeContentType(parsed, responseHeaders);
	}
	applyDocumentPolicy(handler, parsed, responseHeaders, documentPolicy);

	const respcontext: typeof handler.hooks.fetch.response.context = {
		request,
		parsed,
	};
	const respprops: typeof handler.hooks.fetch.response.props = {
		response: {
			body: responseBody,
			headers: responseHeaders,
			status: response.status,
			statusText: response.statusText,
		},
	};

	await Tap.dispatch(handler.hooks.fetch.response, respcontext, respprops);

	return respprops.response;
}

export async function doNetworkFetch(
	handler: ScramjetFetchHandler,
	request: ScramjetFetchRequest,
	parsed: ScramjetFetchParsed,
	newheaders: ScramjetHeaders,
): Promise<BareResponse> {
	const init = {
		body: request.body,
		headers: newheaders.toRawHeaders(),
		method: request.method,
		redirect: "manual",
	} as BareRequestInit;

	const reqcontext: typeof handler.hooks.fetch.request.context = {
		client: handler.client,
		request,
		parsed,
	};
	const reqprops: typeof handler.hooks.fetch.request.props = {
		init,
		url: parsed.url,
	};
	await Tap.dispatch(handler.hooks.fetch.request, reqcontext, reqprops);
	let earlyResponse: BareResponse;

	if (reqprops.earlyResponse) {
		const resp = reqprops.earlyResponse;
		if ("rawHeaders" in resp) {
			// it's a bare response
			earlyResponse = resp;
		} else {
			// it's a native response, convert it
			earlyResponse = BareResponse.fromNativeResponse(resp);
		}
	} else {
		earlyResponse = await handler.client.fetch(reqprops.url, reqprops.init);
	}

	const prerespcontext: typeof handler.hooks.fetch.preresponse.context = {
		request,
		parsed,
	};

	const prerespprops: typeof handler.hooks.fetch.preresponse.props = {
		response: earlyResponse,
	};

	await Tap.dispatch(
		handler.hooks.fetch.preresponse,
		prerespcontext,
		prerespprops,
	);

	return prerespprops.response;
}

function isBlobOrDataUrl(url: _URL): boolean {
	return url.protocol === "blob:" || url.protocol === "data:";
}

async function handleBlobOrDataUrlFetch(
	handler: ScramjetFetchHandler,
	request: ScramjetFetchRequest,
	parsed: ScramjetFetchParsed,
): Promise<ScramjetFetchResponse> {
	let response: BareResponse;
	// the method travels with the URL, since the platform decides what each
	// method means for its scheme
	const init = { method: request.method };

	if (parsed.url.protocol === "data:") {
		// recovered once, by the codec that wrote it, when the request was
		// parsed, rather than read again from a normalized path that carries
		// neither query nor fragment
		response = BareResponse.fromNativeResponse(
			await handler.fetchDataUrl(parsed.url.href, init),
		);
	} else {
		// Use `parsed.url.href` (already decoded by `unrewriteUrl`) rather than the
		// raw pathname slice, because the JS rewriter's static `import` rewrites
		// percent-encode `blob:` specifiers (`blob%3A...`) via `codecEncode`.
		const blobUrl = unrewriteBlob(
			parsed.url.href,
			handler.context,
			parsed.meta,
		);
		if (parsed.isFakeDataURL) {
			/*
			 * A data: URL too long for the wire, parked in a control blob that
			 * holds its text. Reading that blob is ours, so it is a GET whatever
			 * the page asked for; the page's method belongs to the data: fetch.
			 *
			 * The marker is a query parameter a page can write, naming a blob
			 * the page may own, so the text is untrusted: anything but a data:
			 * URL is refused, and the parsed URL is what is fetched. Nothing
			 * revokes the blob, since a request is no authority to destroy what
			 * a forged marker names. Whoever made it releases it
			 */
			const control = await handler.fetchBlobUrl(blobUrl, { method: "GET" });
			let recovered: _URL | null = null;
			try {
				recovered = new _URL(await control.text());
			} catch {
				recovered = null;
			}
			if (!recovered || recovered.protocol !== "data:") {
				throw new TypeError(
					"a fake data URL did not hold a data: URL, so it is not fetched",
				);
			}
			response = BareResponse.fromNativeResponse(
				await handler.fetchDataUrl(recovered.href, init),
			);
		} else {
			response = BareResponse.fromNativeResponse(
				await handler.fetchBlobUrl(blobUrl, init),
			);
		}
	}

	const headers = ScramjetHeaders.fromRawHeaders(response.rawHeaders);
	// carried before the normalisation, fail-closed headers and isolation headers
	// below, so the page reads back what the blob or data URL actually declared
	attachCarriedHeaders(headers, response.rawHeaders);

	let body: BodyType;
	const documentPolicy = realmDocumentPolicy(handler, parsed);
	if (response.body) {
		body = await rewriteBody(
			handler,
			request,
			parsed,
			response as BareResponse,
			documentPolicy,
			headers,
		);
	}

	// blob urls actually *can* set charsets, so we need to normalize them if it goes down the html path
	normalizeContentType(parsed, headers);
	applyDocumentPolicy(handler, parsed, headers, documentPolicy);

	if (handler.crossOriginIsolated) {
		headers.set("Cross-Origin-Resource-Policy", "same-origin");
		headers.set("Cross-Origin-Opener-Policy", "same-origin");
		headers.set("Cross-Origin-Embedder-Policy", "require-corp");
	}

	return {
		body,
		status: response.status,
		statusText: response.statusText,
		headers: headers,
	};
}

async function handleCookies(
	handler: ScramjetFetchHandler,
	request: ScramjetFetchRequest,
	parsed: ScramjetFetchParsed,
	rawHeaders: RawHeaders,
	status: number,
) {
	const initiator = resolveFetchInitiatorUrl(request, parsed, handler);
	if (!shouldSendCredentials(request, parsed, initiator)) {
		return;
	}
	const values: string[] = [];
	const cookies = [];

	for (const [key, value] of rawHeaders) {
		if (key.toLowerCase() !== "set-cookie") continue;

		values.push(value);
		cookies.push({
			url: parsed.url,
			cookie: value,
		});
	}

	if (cookies.length === 0) {
		return;
	}

	const jar = handler.context.cookieJar;
	if (jar.setResponseCookies) {
		// a store that decides for itself what a response may set is told
		// about the whole response, not one header at a time
		await jar.setResponseCookies({
			url: parsed.url,
			cookies: values,
			status,
			method: request.method,
			destination: parsed.destination,
			mode: request.mode,
			cache: request.cache,
			rawReferrer: request.rawReferrer,
			referrer: request.referrer,
			rawClientUrl: request.rawClientUrl,
			clientId: request.clientId,
			crossSiteRedirect: parsed.crossSiteRedirect,
		});
	} else {
		for (const value of values) {
			await jar.setCookies(value, parsed.url, false);
		}
	}

	await handler.sendSetCookie(cookies, {
		destination: parsed.destination,
	});
}
