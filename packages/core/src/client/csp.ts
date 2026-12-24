import { internalMirrorAttribute } from "@/runtime-identity";
import type { ScramjetClient } from "@client/index";
import {
	_Map as Map,
	_WeakSet as WeakSet,
	String_replace,
	String_split,
	String_toLowerCase,
	drain,
} from "@/shared/snapshot";

type Policy = Map<string, string[]>;
export type CspState = {
	policies: Policy[];
	flush: () => void;
	dirty: boolean;
};

function parse(value: string): Policy {
	const policy: Policy = new Map();
	for (const directive of drain(String_split(value, ";"))) {
		const parts = String_split(
			String_replace(directive, /^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, ""),
			/[\t\n\f\r ]+/,
		);
		const values: string[] = [];
		for (let i = 1; i < parts.length; i++) values[i - 1] = parts[i];
		const key = String_toLowerCase(parts[0]);
		if (key && !policy.has(key)) policy.set(key, values);
	}
	return policy;
}

function parsePolicies(headerValue: string): Policy[] {
	const out: Policy[] = [];
	const parts = String_split(headerValue, ",");
	for (let i = 0; i < parts.length; i++) {
		out[out.length] = parse(parts[i]);
	}
	return out;
}

function listHasTokenCaseInsensitive(
	list: string[] | undefined,
	lowerToken: string,
): boolean {
	if (!list) return false;
	for (let i = 0; i < list.length; i++) {
		if (String_toLowerCase(list[i]) === lowerToken) return true;
	}
	return false;
}

export function invalidateCsp(client: ScramjetClient): void {
	const state = client.box.cspStates.get(client);
	if (state) state.dirty = true;
}

/** The enforced policy container; it survives removal of a delivering meta. */
export function initializeCsp(client: ScramjetClient): CspState {
	const existing = client.box.cspStates.get(client);
	if (existing) return existing;
	const state: CspState = {
		policies: parsePolicies(
			client.initHeaders?.get("content-security-policy") ?? "",
		),
		flush() {},
		dirty: true,
	};
	client.box.cspStates.set(client, state);
	if (!("window" in client.global)) return state;
	const global = new client.native.window(client.global);
	const document = global.document;
	if (!document) return state;
	const nDocument = new client.native.Document(document);
	if (nDocument.URL === "about:blank" || nDocument.URL === "about:srcdoc") {
		const creator =
			global.parent !== client.global ? global.parent : global.opener;
		const parent = creator && client.box.globals.get(creator);
		if (parent && parent !== client) {
			const inherited = policiesFor(parent);
			// Copy the container, not a live link: subsequent parent policies do
			// not change the initial document's policy container.
			const copy: Policy[] = [];
			for (let i = 0; i < inherited.length; i++) copy[i] = inherited[i];
			state.policies = copy;
		}
	}

	// https://html.spec.whatwg.org/multipage/semantics.html#attr-meta-http-equiv-content-security-policy -
	// a policy meta counts once it is a child of the head, and keeps counting
	// after it is removed. Keep the fast path via head/count/lastChild + explicit
	// dirty flag invalidated on <meta> mutations and insertions.
	const seen = new WeakSet<Element>();
	let lastHead: Element | null = null;
	let lastCount = -1;
	let lastChild: Element | null = null;
	state.flush = () => {
		const head = nDocument.head;
		if (!head) return;
		const nHead = new client.native.Element(head);
		const count = nHead.childElementCount;
		const child = nHead.lastElementChild;
		if (
			!state.dirty &&
			head === lastHead &&
			count === lastCount &&
			child === lastChild
		) {
			return;
		}
		state.dirty = false;
		lastHead = head;
		lastCount = count;
		lastChild = child;
		const children = nHead.children;
		for (let i = 0; i < children.length; i++) {
			const element = new client.native.Element(children[i]);
			if (
				element.localName !== "meta" ||
				element.namespaceURI !== "http://www.w3.org/1999/xhtml" ||
				seen.has(children[i])
			)
				continue;
			const equiv = element.getAttribute("http-equiv");
			if (
				equiv === null ||
				String_toLowerCase(equiv) !== "content-security-policy"
			)
				continue;
			const value =
				element.getAttribute(internalMirrorAttribute("content")) ??
				element.getAttribute("content");
			if (!value) continue;
			seen.add(children[i]);
			const parsed = parsePolicies(value);
			for (let j = 0; j < parsed.length; j++) {
				const policy = parsed[j];
				policy.delete("report-uri");
				policy.delete("frame-ancestors");
				policy.delete("sandbox");
				state.policies[state.policies.length] = policy;
			}
		}
	};

	return state;
}

export function policiesFor(client: ScramjetClient): Policy[] {
	const state = initializeCsp(client);
	state.flush();
	return state.policies;
}

export function assertEvalAllowed(client: ScramjetClient): void {
	// script-src-elem/attr do not control string compilation. Every enforced
	// policy must allow it, with default-src as the fallback for script-src.
	// https://w3c.github.io/webappsec-csp/#can-compile-strings
	const policies = policiesFor(client);
	let trustedRequired = false;
	for (let i = 0; i < policies.length; i++) {
		if (
			listHasTokenCaseInsensitive(
				policies[i].get("require-trusted-types-for"),
				"'script'",
			)
		) {
			trustedRequired = true;
			break;
		}
	}
	for (const policy of drain(policies)) {
		const sources = policy.get("script-src") ?? policy.get("default-src");
		if (
			trustedRequired &&
			listHasTokenCaseInsensitive(sources, "'trusted-types-eval'")
		)
			continue;
		if (sources && !listHasTokenCaseInsensitive(sources, "'unsafe-eval'")) {
			const global = new client.native.window(client.global);
			throw new global.EvalError(
				"Evaluating a string as JavaScript violates this document's Content Security Policy.",
			);
		}
	}
}
