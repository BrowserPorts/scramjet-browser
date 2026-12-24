import { providers } from "@/shared/providers";
import { SafeSet } from "@/shared/htmlparser/safe";
import {
	String_indexOf,
	String_slice,
	String_split,
	String_startsWith,
	String_toLowerCase,
} from "@/shared/snapshot";

const secondLevel = new SafeSet([
	"co",
	"com",
	"org",
	"net",
	"ac",
	"gov",
	"edu",
	"ne",
	"or",
	"go",
	"gv",
]);

function isIpLiteral(hostname: string): boolean {
	return /^[\d.]+$/.test(hostname) || String_indexOf(hostname, ":") !== -1;
}

/**
 * Fallback eTLD+1 heuristic used when no Public Suffix List provider is
 * registered (such as in the minimal and frame bundles).
 */
export function defaultRegistrableDomain(hostname: string): string {
	const lower = String_toLowerCase(hostname);
	if (isIpLiteral(lower)) return lower;

	const labels = String_split(lower, ".");
	const tld = labels[labels.length - 1];
	if (tld === "localhost") return "localhost";
	if (labels.length <= 2) return lower;

	const take =
		tld.length === 2 && secondLevel.has(labels[labels.length - 2]) ? 3 : 2;

	return labels.slice(-take).join(".");
}

/**
 * Fallback public-suffix predicate used when no PSL provider is registered.
 */
export function defaultIsPublicSuffix(domain: string): boolean {
	const lower = String_toLowerCase(domain);
	if (!lower || isIpLiteral(lower)) return false;
	const labels = String_split(lower, ".");
	if (labels.length === 1) {
		return lower !== "localhost";
	}
	if (
		labels.length === 2 &&
		labels[1].length === 2 &&
		secondLevel.has(labels[0])
	) {
		return true;
	}
	return false;
}

/**
 * The registrable domain (eTLD+1) of `hostname`, backed by the registered PSL
 * provider (`parse-domain` in the full bundle) with a lightweight fallback.
 */
export function registrableDomain(hostname: string): string {
	const custom = providers().registrableDomain;
	if (custom) return custom(hostname);
	return defaultRegistrableDomain(hostname);
}

/**
 * Whether `domain` is itself a public suffix (e.g. `com`, `co.uk`, `github.io`).
 */
export function isPublicSuffix(domain: string): boolean {
	const custom = providers().isPublicSuffix;
	if (custom) return custom(domain);
	return defaultIsPublicSuffix(domain);
}

export function isLoopbackHost(hostname: string): boolean {
	const lower = String_toLowerCase(hostname);
	if (lower === "localhost" || lower === "localhost.") return true;
	if (lower.endsWith(".localhost") || lower.endsWith(".localhost.")) {
		return true;
	}
	if (lower === "[::1]" || lower === "::1") return true;
	if (/^127\.(?:\d{1,3})\.(?:\d{1,3})\.(?:\d{1,3})$/.test(lower)) {
		return true;
	}
	return false;
}

/**
 * Whether a URL is potentially trustworthy per
 * https://w3c.github.io/webappsec-secure-contexts/#is-url-trustworthy.
 */
export function isPotentiallyTrustworthy(url: URL): boolean {
	const protocol = url.protocol;
	if (protocol === "https:" || protocol === "wss:" || protocol === "file:") {
		return true;
	}
	if (protocol !== "http:" && protocol !== "ws:") {
		return false;
	}
	return isLoopbackHost(url.hostname);
}

function normalizedSiteScheme(protocol: string): string {
	if (protocol === "ws:") return "http:";
	if (protocol === "wss:") return "https:";
	return protocol;
}

/**
 * Schemeful same-site comparison per RFC 6265bis / HTML Living Standard,
 * treating `ws:` as `http:` and `wss:` as `https:`.
 */
export function isSchemefulSameSite(a: URL, b: URL): boolean {
	if (normalizedSiteScheme(a.protocol) !== normalizedSiteScheme(b.protocol)) {
		return false;
	}
	const hostA = String_startsWith(a.hostname, "[")
		? String_slice(a.hostname, 1, -1)
		: a.hostname;
	const hostB = String_startsWith(b.hostname, "[")
		? String_slice(b.hostname, 1, -1)
		: b.hostname;
	return registrableDomain(hostA) === registrableDomain(hostB);
}
