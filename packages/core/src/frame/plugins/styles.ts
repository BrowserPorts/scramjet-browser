import type { ScramjetMinimalClient } from "@/minimal/client";
import { NativeMap, NativeURL, NativeWeakMap } from "@/minimal/natives";
import type { ScramjetMinimalPlugin } from "@/plugins/types";
import { cssMayHoldUrl, rewriteCssUrls } from "@rewriters/css";
import {
	Object_getOwnPropertyDescriptor,
	Reflect_apply,
} from "@/shared/snapshot";
import { frameOf } from "../state";

const PLACEHOLDER_PREFIX = "data:,__sj";
let placeholderSeq = 0;

interface PreparedCssSwap {
	initial: string;
	placeholders: Map<string, Promise<string>>;
}

/**
 * Replaces external URL references inside CSS text with unique `data:,__sj<n>__` placeholders and
 * kicks off blob fetches for each unique URL. Because `data:` is permitted by frame CSP, the sheet
 * applies immediately with zero CSP violations and zero FOUC; once fetches settle, only the rules
 * containing those placeholders are upgraded in place (never clobbering subsequent CSSOM edits or
 * concurrent `insertRule` calls). Failed fetches remain `data:,` so they never trigger CSP errors.
 */
function prepareConstructedCss(
	client: ScramjetMinimalClient,
	text: string,
	base: URL,
	allowImport: boolean,
): PreparedCssSwap {
	const rawToToken = new NativeMap<string, string>();
	const placeholders = new NativeMap<string, Promise<string>>();
	const initial = rewriteCssUrls(text, (raw, kind) => {
		if (kind === "import" && !allowImport) return raw;
		if (!raw || raw.startsWith("#")) return raw;
		const existing = rawToToken.get(raw);
		if (existing !== undefined) return existing;
		const url = client.resolve(raw, base.href);
		if (!url || ["data:", "blob:", "about:"].includes(url.protocol)) return raw;
		const route = client.route(url);
		if (
			route === "wisp" ||
			route === "plugin" ||
			client.config.resourceTransforms
		) {
			const token = `${PLACEHOLDER_PREFIX}${placeholderSeq++}__`;
			rawToToken.set(raw, token);
			placeholders.set(
				token,
				client
					.blob(url, kind === "import" ? "style" : "other")
					.catch(() => "data:,"),
			);
			return token;
		}
		return raw;
	});
	return { initial, placeholders };
}

/** Inline style properties that can name a URL */
const PROPERTIES = [
	"background",
	"backgroundImage",
	"border",
	"borderImage",
	"borderImageSource",
	"content",
	"cursor",
	"listStyle",
	"listStyleImage",
	"mask",
	"maskImage",
	"shapeOutside",
	"webkitMaskImage",
];

const URLS = /url\(\s*(["']?)(.*?)\1\s*\)/gi;

/**
 * A declaration's text with each URL that loads over the link replaced by a frame-made blob, or
 * null when it names none. A URL that fails to load is left as written.
 */
export function inlineStyleBlobs(
	client: ScramjetMinimalClient,
	text: string,
	base = client.resolutionBase,
): Promise<string> | null {
	if (!/url\(/i.test(text)) return null;
	const swaps: Promise<[string, string]>[] = [];
	for (const match of text.matchAll(URLS)) {
		const url = client.resolve(match[2]!.trim(), base);
		if (!url || client.route(url) !== "wisp") continue;
		swaps.push(
			client.blob(url, "other").then(
				(blob): [string, string] => [match[0], `url("${blob}")`],
				(): [string, string] => [match[0], match[0]],
			),
		);
	}
	if (!swaps.length) return null;
	return Promise.all(swaps).then((pairs) =>
		pairs.reduce((out, [from, to]) => out.split(from).join(to), text),
	);
}

/**
 * Inline styles that name a URL (element.style.backgroundImage, setProperty, cssText and style
 * attributes) would load it natively, which the frame's policy refuses. Each is set as written, so
 * the cascade and reads behave at once, and set again with frame-made blobs in place of its URLs
 * once they load, unless the page changed it meanwhile. Stylesheets carry their own blobs already.
 */
function install(client: ScramjetMinimalClient, self: typeof globalThis) {
	const page = self as Window & typeof globalThis;
	/** Sets a value now, and its blob form later if the value still stands */
	const later = (
		value: unknown,
		read: () => unknown,
		write: (value: string) => void,
	) => {
		const text = String(value);
		const pending = inlineStyleBlobs(client, text);
		if (!pending) return;
		const set = read();
		pending.then((next) => {
			if (next !== text && read() === set) write(next);
		});
	};

	const prototype = page.CSSStyleDeclaration.prototype;
	// Firefox keeps the property accessors on a subclass of its own
	const owner =
		(page as unknown as { CSS2Properties?: { prototype: object } })
			.CSS2Properties?.prototype ?? prototype;
	for (const name of [...PROPERTIES, "cssText"]) {
		const target = Object_getOwnPropertyDescriptor(owner, name)
			? owner
			: prototype;
		if (!Object_getOwnPropertyDescriptor(target, name)?.set) continue;
		client.RawTrap(target, name, {
			set(ctx, value) {
				ctx.set(value);
				later(
					value,
					() => ctx.get(),
					(next) => ctx.set(next),
				);
			},
		});
	}
	const getPropertyValue = prototype.getPropertyValue;
	const getPropertyPriority = prototype.getPropertyPriority;
	const origSetProperty = prototype.setProperty;
	client.Proxy("CSSStyleDeclaration.prototype.setProperty", {
		apply(ctx) {
			const declaration = ctx.this as CSSStyleDeclaration;
			const [name, value, priority] = ctx.args as [
				string,
				unknown,
				string | undefined,
			];
			const result = ctx.call();
			later(
				value,
				() => Reflect_apply(getPropertyValue, declaration, [name]),
				(next) =>
					Reflect_apply(ctx.fn, declaration, [name, next, priority ?? ""]),
			);
			return result;
		},
	});
	const getAttribute = page.Element.prototype.getAttribute;
	client.Proxy("Element.prototype.setAttribute", {
		apply(ctx) {
			const element = ctx.this as Element;
			if (String(ctx.args[0]).toLowerCase() !== "style") return;
			const result = ctx.call();
			later(
				ctx.args[1],
				() => Reflect_apply(getAttribute, element, ["style"]),
				(next) => Reflect_apply(ctx.fn, element, ["style", next]),
			);
			return result;
		},
	});

	// Constructable stylesheets (`new CSSStyleSheet().replaceSync(...)` / `replace(...)` /
	// `insertRule(...)`) and `CSSGroupingRule.prototype.insertRule` bypass `<style>` and `<link>`
	// hooks, so raw font/image URLs would otherwise hit the frame's `blob: data:` CSP.
	const sheetProto = page.CSSStyleSheet?.prototype;
	if (sheetProto) {
		const sheetBaseUrls = new NativeWeakMap<CSSStyleSheet, string>();
		const sheetGenerations = new NativeWeakMap<CSSStyleSheet, number>();
		const bumpGeneration = (sheet: CSSStyleSheet): number => {
			const next = (sheetGenerations.get(sheet) ?? 0) + 1;
			sheetGenerations.set(sheet, next);
			return next;
		};
		const baseForSheet = (sheet: CSSStyleSheet | null | undefined): URL => {
			const explicit = sheet ? sheetBaseUrls.get(sheet) : undefined;
			if (explicit) {
				try {
					return new NativeURL(explicit, client.resolutionBase);
				} catch {}
			}
			const href = sheet?.href;
			if (href) {
				try {
					return new NativeURL(
						client.origins.get(href) ?? href,
						client.resolutionBase,
					);
				} catch {}
			}
			return new NativeURL(client.resolutionBase);
		};

		client.Proxy("CSSStyleSheet", {
			construct(ctx) {
				const sheet = ctx.call() as CSSStyleSheet;
				const init = ctx.args[0] as { baseURL?: unknown } | undefined;
				if (
					init &&
					typeof init === "object" &&
					init.baseURL !== undefined &&
					init.baseURL !== null
				) {
					const rawBase = String(init.baseURL);
					if (rawBase) sheetBaseUrls.set(sheet, rawBase);
				}
				ctx.return(sheet);
			},
		});

		const origReplaceSync = sheetProto.replaceSync;
		const origReplace = sheetProto.replace;
		const origInsertRule = sheetProto.insertRule;
		const origDeleteRule = sheetProto.deleteRule;
		const groupingProto = (
			page as unknown as {
				CSSGroupingRule?: { prototype?: CSSGroupingRule };
			}
		).CSSGroupingRule?.prototype;
		const origGroupInsertRule = groupingProto?.insertRule;
		const origGroupDeleteRule = groupingProto?.deleteRule;

		const replaceTokens = (
			text: string,
			resolved: Map<string, string>,
		): string => {
			let out = text;
			for (const [token, replacement] of resolved) {
				if (out.includes(token)) out = out.split(token).join(replacement);
			}
			return out;
		};

		const upgradeRuleStyle = (
			rule: CSSRule,
			resolved: Map<string, string>,
		): boolean => {
			const style = (rule as { style?: CSSStyleDeclaration }).style;
			if (!style || typeof style.length !== "number") return false;
			let touched = false;
			const len = style.length;
			const props: string[] = [];
			for (let i = 0; i < len; i++) {
				const name = style[i];
				if (name) props.push(name);
			}
			for (const prop of props) {
				const val = Reflect_apply(getPropertyValue, style, [prop]) as string;
				if (!val || !val.includes(PLACEHOLDER_PREFIX)) continue;
				const next = replaceTokens(val, resolved);
				if (next !== val) {
					const priority = Reflect_apply(getPropertyPriority, style, [
						prop,
					]) as string;
					try {
						Reflect_apply(origSetProperty, style, [prop, next, priority]);
						touched = true;
					} catch {}
				}
			}
			return touched;
		};

		const upgradeRuleList = (
			owner: CSSStyleSheet | CSSGroupingRule,
			resolved: Map<string, string>,
			insertFn: ((rule: string, index?: number) => number) | undefined,
			deleteFn: ((index: number) => void) | undefined,
		): void => {
			let rules: CSSRuleList;
			try {
				rules = owner.cssRules;
			} catch {
				return;
			}
			// Snapshot so insert-before-delete on non-style rules does not skew traversal
			const snapshot = Array.from(rules);
			for (const rule of snapshot) {
				if ("cssRules" in rule && (rule as CSSGroupingRule).cssRules) {
					upgradeRuleList(
						rule as CSSGroupingRule,
						resolved,
						origGroupInsertRule,
						origGroupDeleteRule,
					);
				}
				const hasStyle = Boolean(
					(rule as { style?: CSSStyleDeclaration }).style,
				);
				if (hasStyle) {
					upgradeRuleStyle(rule, resolved);
					if (!rule.cssText.includes(PLACEHOLDER_PREFIX)) continue;
				}
				const cssText = rule.cssText;
				if (!cssText.includes(PLACEHOLDER_PREFIX)) continue;
				const nextText = replaceTokens(cssText, resolved);
				if (nextText === cssText || !insertFn || !deleteFn) continue;
				try {
					const current = owner.cssRules;
					let idx = -1;
					for (let i = 0; i < current.length; i++) {
						if (current[i] === rule) {
							idx = i;
							break;
						}
					}
					if (idx === -1) continue;
					// Insert before delete so a syntax error never drops the existing rule
					Reflect_apply(insertFn, owner, [nextText, idx]);
					Reflect_apply(deleteFn, owner, [idx + 1]);
				} catch {}
			}
		};

		const settlePlaceholders = async (
			placeholders: Map<string, Promise<string>>,
		): Promise<Map<string, string>> => {
			const resolved = new NativeMap<string, string>();
			for (const [token, pending] of placeholders) {
				resolved.set(token, await pending);
			}
			return resolved;
		};

		const upgradeSingleRule = (
			owner: CSSStyleSheet | CSSGroupingRule,
			rule: CSSRule | undefined,
			placeholders: Map<string, Promise<string>>,
			insertFn: ((rule: string, index?: number) => number) | undefined,
			deleteFn: ((index: number) => void) | undefined,
		) => {
			if (!rule || placeholders.size === 0) return;
			void settlePlaceholders(placeholders).then((resolved) => {
				try {
					const current = owner.cssRules;
					let idx = -1;
					for (let i = 0; i < current.length; i++) {
						if (current[i] === rule) {
							idx = i;
							break;
						}
					}
					if (idx === -1) return;
					if ("cssRules" in rule && (rule as CSSGroupingRule).cssRules) {
						upgradeRuleList(
							rule as CSSGroupingRule,
							resolved,
							origGroupInsertRule,
							origGroupDeleteRule,
						);
					}
					if ((rule as { style?: CSSStyleDeclaration }).style) {
						upgradeRuleStyle(rule, resolved);
						if (!rule.cssText.includes(PLACEHOLDER_PREFIX)) return;
					}
					const cssText = rule.cssText;
					if (!cssText.includes(PLACEHOLDER_PREFIX)) return;
					const nextText = replaceTokens(cssText, resolved);
					if (nextText !== cssText && insertFn && deleteFn) {
						Reflect_apply(insertFn, owner, [nextText, idx]);
						Reflect_apply(deleteFn, owner, [idx + 1]);
					}
				} catch {}
			});
		};

		if (typeof origReplaceSync === "function") {
			client.Proxy("CSSStyleSheet.prototype.replaceSync", {
				apply(ctx) {
					const sheet = ctx.this as CSSStyleSheet;
					const text = String(ctx.args[0] ?? "");
					if (!cssMayHoldUrl(text)) {
						const result = ctx.call();
						bumpGeneration(sheet);
						ctx.return(result);
						return;
					}
					const base = baseForSheet(sheet);
					const { initial, placeholders } = prepareConstructedCss(
						client,
						text,
						base,
						false,
					);
					const result = Reflect_apply(ctx.fn, sheet, [initial]);
					const gen = bumpGeneration(sheet);
					if (placeholders.size > 0) {
						void settlePlaceholders(placeholders).then((resolved) => {
							if (sheetGenerations.get(sheet) !== gen) return;
							upgradeRuleList(sheet, resolved, origInsertRule, origDeleteRule);
						});
					}
					ctx.return(result);
				},
			});
		}

		if (typeof origReplace === "function") {
			client.Proxy("CSSStyleSheet.prototype.replace", {
				apply(ctx) {
					const sheet = ctx.this as CSSStyleSheet;
					const text = String(ctx.args[0] ?? "");
					if (!cssMayHoldUrl(text)) {
						const promise = ctx.call() as Promise<CSSStyleSheet>;
						if (
							sheet &&
							typeof sheet === "object" &&
							typeof promise?.then === "function"
						) {
							void promise.then(
								() => {
									bumpGeneration(sheet);
								},
								() => undefined,
							);
						}
						ctx.return(promise);
						return;
					}
					if (!(sheet instanceof page.CSSStyleSheet)) return;
					const base = baseForSheet(sheet);
					const { initial, placeholders } = prepareConstructedCss(
						client,
						text,
						base,
						false,
					);
					// Apply immediately so native validation, concurrency, and styling happen right away;
					// advance generation only when the native replace fulfills so a rejected replace never
					// invalidates an active sheet's pending upgrades.
					const promise = Reflect_apply(ctx.fn, sheet, [
						initial,
					]) as Promise<CSSStyleSheet>;
					void promise.then(
						() => {
							const gen = bumpGeneration(sheet);
							if (placeholders.size > 0) {
								void settlePlaceholders(placeholders).then((resolved) => {
									if (sheetGenerations.get(sheet) !== gen) return;
									upgradeRuleList(
										sheet,
										resolved,
										origInsertRule,
										origDeleteRule,
									);
								});
							}
						},
						() => undefined,
					);
					ctx.return(promise);
				},
			});
		}

		if (typeof origInsertRule === "function") {
			client.Proxy("CSSStyleSheet.prototype.insertRule", {
				apply(ctx) {
					const sheet = ctx.this as CSSStyleSheet;
					const ruleText = String(ctx.args[0] ?? "");
					if (!cssMayHoldUrl(ruleText)) return;
					const base = baseForSheet(sheet);
					const { initial, placeholders } = prepareConstructedCss(
						client,
						ruleText,
						base,
						true,
					);
					const args = ctx.args.length > 1 ? [initial, ctx.args[1]] : [initial];
					const insertedIndex = Reflect_apply(ctx.fn, sheet, args) as number;
					if (placeholders.size > 0) {
						let insertedRule: CSSRule | undefined;
						try {
							insertedRule = sheet.cssRules[insertedIndex];
						} catch {}
						upgradeSingleRule(
							sheet,
							insertedRule,
							placeholders,
							origInsertRule,
							origDeleteRule,
						);
					}
					ctx.return(insertedIndex);
				},
			});
		}

		if (typeof origGroupInsertRule === "function") {
			client.Proxy("CSSGroupingRule.prototype.insertRule", {
				apply(ctx) {
					const group = ctx.this as CSSGroupingRule;
					const ruleText = String(ctx.args[0] ?? "");
					if (!cssMayHoldUrl(ruleText)) return;
					const base = baseForSheet(group.parentStyleSheet);
					const { initial, placeholders } = prepareConstructedCss(
						client,
						ruleText,
						base,
						false,
					);
					const args = ctx.args.length > 1 ? [initial, ctx.args[1]] : [initial];
					const insertedIndex = Reflect_apply(ctx.fn, group, args) as number;
					if (placeholders.size > 0) {
						let insertedRule: CSSRule | undefined;
						try {
							insertedRule = group.cssRules[insertedIndex];
						} catch {}
						upgradeSingleRule(
							group,
							insertedRule,
							placeholders,
							origGroupInsertRule,
							origGroupDeleteRule,
						);
					}
					ctx.return(insertedIndex);
				},
			});
		}
	}
}

export default {
	name: "frame-styles",
	scope: ["window"],
	enabled: (client: ScramjetMinimalClient) => frameOf(client) !== null,
	install,
} satisfies ScramjetMinimalPlugin<ScramjetMinimalClient>;
