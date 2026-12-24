import {
	type CssKind,
	cssMayHoldUrl,
	rewriteCss,
	unrewriteCss,
} from "@rewriters/css";
import { GlobalScope, ScramjetClient } from "@client/index";
import {
	Object_defineProperty,
	Object_getOwnPropertyDescriptor,
	Object_getOwnPropertyNames,
	Object_getPrototypeOf,
	Reflect_apply,
	Reflect_defineProperty,
	Reflect_get,
	Reflect_set,
	Number_isInteger,
	_Map,
	_Set,
	_URL,
	_WeakMap,
	drain,
} from "@/shared/snapshot";
import { type URLMeta } from "@rewriters/url";
import {
	Arguments,
	Constructor,
	Returns,
	Type,
	idlDOMString,
} from "@client/webidl";
import { mirrorAttributeName } from "@client/attributes";

export default function (client: ScramjetClient, self: Self) {
	const sheetBaseUrls = new _WeakMap<CSSStyleSheet, URL>();

	const metaForSheet = (sheet: CSSStyleSheet | null | undefined): URLMeta => {
		if (!sheet) return client.meta;
		const explicit = sheetBaseUrls.get(sheet);
		if (explicit) {
			return { ...client.meta, origin: client.meta.origin, base: explicit };
		}
		try {
			const rawHref = new client.native.CSSStyleSheet(sheet).href;
			if (rawHref) {
				const siteHref = client.unrewriteUrl(rawHref);
				return {
					...client.meta,
					origin: client.meta.origin,
					base: new _URL(siteHref),
				};
			}
		} catch {}
		return client.meta;
	};

	const rewrite = (
		css: string,
		kind: CssKind = "stylesheet",
		meta: URLMeta = client.meta,
	) => rewriteCss(css, client.context, meta, kind);
	const unrewrite = (css: string, kind: CssKind = "stylesheet") =>
		unrewriteCss(css, client.context, kind);
	const attrs = client.attributes;
	const STYLE_MIRROR = mirrorAttributeName("style");

	/**
	 * After a write through an element's inline style - CSSOM or typed OM -
	 * bring its `style` mirror into line with what the write left behind.
	 *
	 * The write changes the attribute the document holds and nothing else, so
	 * a mirror recorded by an earlier `setAttribute` or by the parser would go
	 * on answering `getAttribute("style")` with the value before it. And an
	 * element that had no style attribute at all now has one carrying
	 * rewritten URLs and no mirror to hide them. Either way the page is owed
	 * the serialization the engine produced, with its URLs as the page wrote
	 * them.
	 */
	const touched = (declaration: object, written?: string) => {
		const owner = client.box.inlineStyleOwners.get(declaration);
		if (!owner) return;

		// an element with no mirror has nothing of ours in its style - every
		// path that writes a rewritten URL there writes the mirror with it - and
		// a write with no URL in it cannot add one. Reading the attribute back
		// is what this skips: it serializes the whole declaration block
		if (
			written !== undefined &&
			!cssMayHoldUrl(written) &&
			!attrs.raw.has(owner, STYLE_MIRROR)
		) {
			return;
		}

		// only when it changes: an attribute write queues a MutationRecord
		// even with the same value, and an observer that writes the style it
		// was told about would then hear about it again, forever. A write the
		// engine left the attribute alone for gives the page no record
		const current = attrs.raw.get(owner, "style");
		const mirror = attrs.raw.get(owner, STYLE_MIRROR);
		if (current === null) {
			if (mirror !== null) attrs.raw.remove(owner, STYLE_MIRROR);
			return;
		}
		const next = unrewrite(current, "declarations");
		// nothing of ours in it, so the attribute already reads as the page's.
		// A mirror kept in step with it would be a second attribute write -
		// and a second MutationRecord - on every style write an animation makes
		if (next === current) {
			if (mirror !== null) attrs.raw.remove(owner, STYLE_MIRROR);
			return;
		}
		if (mirror !== next) attrs.raw.set(owner, STYLE_MIRROR, next);
	};

	// https://drafts.csswg.org/cssom/#the-cssstyledeclaration-interface
	client.Intercept(
		class extends CSSStyleDeclaration {
			@Arguments("CSSOMString")
			@Returns("CSSOMString")
			getPropertyValue(property: string): string {
				const target = client.box.styleTargets.get(this);
				const value = target
					? new client.native.CSSStyleDeclaration(target).getPropertyValue(
							property,
						)
					: super.getPropertyValue(property);

				return value ? unrewrite(value, "value") : value;
			}

			// needs the unrewrite - it returns the value it removed
			@Arguments("CSSOMString")
			@Returns("CSSOMString")
			removeProperty(property: string): string {
				const target = client.box.styleTargets.get(this);
				const removed = target
					? new client.native.CSSStyleDeclaration(target).removeProperty(
							property,
						)
					: super.removeProperty(property);
				touched(target ?? this, "");

				return removed ? unrewrite(removed, "value") : removed;
			}

			// the empty string is not a value to rewrite, it is the spec's signal
			// to remove the property, so it has to pass through untouched.
			// `priority` defaults to "" in the IDL; the parser discards defaults, so
			// it is not spelled out here
			@Arguments(
				"CSSOMString",
				"[LegacyNullToEmptyString] CSSOMString",
				"optional [LegacyNullToEmptyString] CSSOMString priority",
			)
			@Returns("undefined")
			setProperty(property: string, value: string, priority?: string): void {
				const target = client.box.styleTargets.get(this);
				const rewritten = value ? rewrite(value, "value") : value;
				if (target) {
					new client.native.CSSStyleDeclaration(target).setProperty(
						property,
						rewritten,
						priority,
					);
				} else {
					super.setProperty(property, rewritten, priority);
				}
				touched(target ?? this, value);
			}

			// a plugin can keep these accessors and call them with the wrapper
			// `style` hands out, which the native accessors refuse as a receiver
			@Type("[LegacyNullToEmptyString] CSSOMString")
			get cssText(): string {
				const target = client.box.styleTargets.get(this);
				if (target) {
					return unrewrite(
						new client.native.CSSStyleDeclaration(target).cssText,
						"declarations",
					);
				}

				return unrewrite(super.cssText, "declarations");
			}

			@Type("[LegacyNullToEmptyString] CSSOMString")
			set cssText(value: string) {
				const target = client.box.styleTargets.get(this);
				const rewritten = rewrite(value, "declarations");
				if (target) {
					new client.native.CSSStyleDeclaration(target).cssText = rewritten;
					touched(target, value);

					return;
				}
				super.cssText = rewritten;
				touched(this, value);
			}
		},
	);

	// https://drafts.csswg.org/cssom/#the-stylesheet-interface
	client.Intercept(
		class extends StyleSheet {
			@Type("USVString?")
			get href(): string | null {
				const val = super.href;
				return val ? client.unrewriteUrl(val) : val;
			}
		},
	);

	if ("CSSImportRule" in self) {
		client.Intercept(
			class extends CSSImportRule {
				@Type("USVString")
				get href(): string {
					const val = super.href;
					return val ? client.unrewriteUrl(val) : val;
				}
			},
		);
	}

	// https://drafts.csswg.org/cssom/#the-cssstylesheet-interface
	client.Intercept(
		class extends CSSStyleSheet {
			@Constructor("optional CSSStyleSheetInit")
			static konstructor(options?: CSSStyleSheetInit) {
				let siteBase: URL | null = null;
				let nextOptions = options;
				if (
					options &&
					typeof options === "object" &&
					"baseURL" in options &&
					options.baseURL !== undefined
				) {
					const rawBase = idlDOMString(options.baseURL);
					try {
						siteBase = new _URL(rawBase, client.meta.base);
						nextOptions = {
							...options,
							baseURL: client.rewriteUrl(siteBase.href),
						};
					} catch {
						// let native validate invalid baseURL
					}
				}
				const sheet =
					nextOptions !== undefined ? new this(nextOptions) : new this();
				if (siteBase) sheetBaseUrls.set(sheet, siteBase);
				return sheet;
			}

			@Arguments("CSSOMString", "optional unsigned long index = 0")
			@Returns("unsigned long")
			insertRule(rule: string, index?: number): number {
				return super.insertRule(
					rewrite(rule, "stylesheet", metaForSheet(this)),
					index,
				);
			}

			/**
			 * Blink's legacy alias for `insertRule`, spelled as a whole rule split
			 * in two. `style` is a declaration block body and carries `url()` just
			 * as `insertRule`'s does, so it needs the same rewrite - without this
			 * it was the one way left to get an unrewritten URL into a stylesheet.
			 * Absent on an engine that does not have it, which `Intercept` skips.
			 */
			@Arguments(
				"optional DOMString",
				"optional DOMString",
				"optional unsigned long",
			)
			@Returns("long")
			addRule(selector?: string, style?: string, index?: number): number {
				return super.addRule(
					selector,
					style ? rewrite(style, "declarations", metaForSheet(this)) : style,
					index,
				);
			}

			@Arguments("USVString")
			@Returns("Promise<CSSStyleSheet>")
			async replace(text: string): Promise<CSSStyleSheet> {
				return super.replace(rewrite(text, "stylesheet", metaForSheet(this)));
			}

			@Arguments("USVString")
			@Returns("undefined")
			replaceSync(text: string): void {
				super.replaceSync(rewrite(text, "stylesheet", metaForSheet(this)));
			}
		},
	);

	// Missing CSS rule insertion sinks: @media/@supports/@layer/@container
	// (CSSGroupingRule), CSS Nesting (CSSStyleRule.insertRule), and @keyframes.
	if ("CSSGroupingRule" in self) {
		client.Intercept(
			class extends CSSGroupingRule {
				@Arguments("CSSOMString", "optional unsigned long index = 0")
				@Returns("unsigned long")
				insertRule(rule: string, index?: number): number {
					return super.insertRule(
						rewrite(rule, "stylesheet", metaForSheet(super.parentStyleSheet)),
						index,
					);
				}
			},
		);
	}

	if (
		"CSSKeyframesRule" in self &&
		"appendRule" in self.CSSKeyframesRule.prototype
	) {
		client.Intercept(
			class extends CSSKeyframesRule {
				@Arguments("CSSOMString")
				@Returns("undefined")
				appendRule(rule: string): void {
					super.appendRule(
						rewrite(rule, "stylesheet", metaForSheet(super.parentStyleSheet)),
					);
				}
			},
		);
	}

	client.Intercept(
		class extends CSSRule {
			@Type("CSSOMString")
			get cssText(): string {
				return unrewrite(super.cssText);
			}
		},
	);

	// https://drafts.css-houdini.org/css-typed-om-1/#cssstylevalue
	if ("CSSStyleValue" in self) {
		client.Intercept(
			class extends CSSStyleValue {
				@Arguments("USVString", "USVString")
				@Returns("CSSStyleValue")
				static parse(property: string, cssText: string): CSSStyleValue {
					return super.parse(
						property,
						cssText ? rewrite(cssText, "value") : cssText,
					);
				}

				@Arguments("USVString", "USVString")
				@Returns("sequence<CSSStyleValue>")
				static parseAll(property: string, cssText: string): CSSStyleValue[] {
					return super.parseAll(
						property,
						cssText ? rewrite(cssText, "value") : cssText,
					);
				}
			},
		);
	}

	/**
	 * Blink installs the ~740 CSS property attributes as own properties of every
	 * declaration - `CSSStyleDeclaration.prototype` has ten own keys and not one
	 * of them is a CSS property. There is no shared accessor to intercept, so a
	 * declaration handed to the page has to be wrapped per instance.
	 *
	 * What the wrapper must not be is a guess. The classification below is
	 * exact: a key names a CSS attribute iff the declaration reports it as its
	 * own and it is not an array index. That is the browser's own installation
	 * answering the question, so it covers camelCase, the dashed spelling and
	 * both vendor-prefix casings with no list to keep in sync, and it excludes
	 * page-set expandos, which the previous `in CSSStyleDeclaration.prototype`
	 * test silently ran through the CSS un-rewriter.
	 */
	const isIndex = (prop: string) => {
		const n = +prop;

		return Number_isInteger(n) && n >= 0 && `${n}` === prop;
	};

	const toCssValue = (value: unknown) =>
		value === null ? "" : idlDOMString(value);

	/**
	 * The CSS attribute names carried by each kind of declaration, taken once
	 * from the first one of that kind we are handed.
	 *
	 * Testing `Object.hasOwn` per access does not work: an expando becomes an
	 * own property the moment it is written, so `el.style.mine = "x"` is a CSS
	 * attribute from the second read onwards and the page's own string goes
	 * back through the CSS un-rewriter. Remembering the expandos instead has a
	 * worse failure: it caches a *negative* verdict, so any name that is
	 * momentarily not own is poisoned for the life of the declaration and stops
	 * being rewritten at all.
	 *
	 * A snapshot has neither problem. It is also per *kind* rather than per
	 * declaration: the set runs to ~740 names, and one copy per wrapped
	 * declaration would cost more than the page's own style objects. The kind
	 * is the interface handing the declaration out, which each `style`
	 * interceptor below already names in its `@Type` - so a
	 * `CSSFontFaceDescriptors` brings `src` and a `CSSMarginDescriptors` brings
	 * its own set, with no list here to keep in sync with any of them.
	 *
	 * The declaration it is taken from is pristine: every path to one goes
	 * through a `style` getter below, and the snapshot happens on the first of
	 * those, so the page has never held it. Array indices are dropped - a rule
	 * that already has declarations carries some, and they are not attributes.
	 */
	const NON_CSS_DECL_KEYS = new _Set([
		"cssText",
		"length",
		"parentRule",
		"constructor",
	]);

	// Snapshot CSS property names from prototypes at install time (before page
	// code can add expandos). Covers Gecko (`CSS2Properties.prototype`), WebKit
	// (`CSSStyleDeclaration.prototype`), and modern Blink (`CSSStyleProperties.prototype`).
	const collectProtoCssNames = (proto: object | null, into: _Set<string>) => {
		const objProto = self.Object.prototype;
		let cur: object | null = proto;
		while (cur && cur !== objProto) {
			const keys = Object_getOwnPropertyNames(cur);
			for (let i = 0; i < keys.length; i++) {
				const name = keys[i];
				if (isIndex(name) || NON_CSS_DECL_KEYS.has(name)) continue;
				const desc = Object_getOwnPropertyDescriptor(cur, name);
				if (!desc || typeof desc.value === "function") continue;
				if (typeof desc.get === "function") into.add(name);
			}
			cur = Object_getPrototypeOf(cur);
		}
	};

	const cssAttributesByKind = new _Map<string, _Set<string>>();
	const ownSnapshottedKinds = new _Set<string>();
	const baseCssProps = new _Set<string>();
	const stylePropCtors = [
		(self as any).CSSStyleProperties,
		(self as any).CSS2Properties,
		self.CSSStyleDeclaration,
	];
	for (let i = 0; i < stylePropCtors.length; i++) {
		const ctor = stylePropCtors[i];
		if (ctor && ctor.prototype)
			collectProtoCssNames(ctor.prototype, baseCssProps);
	}
	cssAttributesByKind.set("CSSStyleProperties", baseCssProps);

	// Intercept URL-carrying CSS property getters directly on the prototype
	// where `getComputedStyle(el).backgroundImage` reads them (Gecko/WebKit/
	// Chromium with CSSStyleProperties prototype accessors). Where Blink keeps
	// CSS properties as own instance properties instead, fall back to a slim
	// `getComputedStyle` proxy that only unrewrites those URL properties.
	const URL_CSS_PROPS = [
		"background",
		"backgroundImage",
		"borderImage",
		"borderImageSource",
		"content",
		"cursor",
		"filter",
		"listStyle",
		"listStyleImage",
		"mask",
		"maskImage",
		"offsetPath",
		"shapeOutside",
		"clipPath",
	];
	const URL_CSS_PROPS_SET = new _Set<string>(URL_CSS_PROPS);
	const computedProto =
		(self as any).CSSStyleProperties?.prototype ??
		(self as any).CSS2Properties?.prototype ??
		self.CSSStyleDeclaration?.prototype;
	let protoHookedUrlProps = false;
	if (computedProto) {
		for (let i = 0; i < URL_CSS_PROPS.length; i++) {
			const prop = URL_CSS_PROPS[i];
			const desc = Object_getOwnPropertyDescriptor(computedProto, prop);
			if (!desc?.get || !desc.configurable) continue;
			protoHookedUrlProps = true;
			const nativeGet = desc.get;
			const wrappedGet = new Proxy(nativeGet, {
				apply(target, thisArg, args) {
					const real = client.box.styleTargets.get(thisArg) ?? thisArg;
					const val = Reflect_apply(target, real, args);
					return typeof val === "string" && val ? unrewrite(val, "value") : val;
				},
			});
			client.box.unproxy.set(wrappedGet, nativeGet);
			Object_defineProperty(computedProto, prop, {
				get: wrappedGet,
				set: desc.set,
				enumerable: desc.enumerable,
				configurable: true,
			});
		}
	}

	if (!protoHookedUrlProps && "getComputedStyle" in self) {
		const wrapComputedStyle = (
			style: CSSStyleDeclaration,
		): CSSStyleDeclaration => {
			const proxy: CSSStyleDeclaration = new Proxy(style, {
				get(target, prop) {
					const val = Reflect_get(target, prop);
					if (
						typeof prop === "string" &&
						URL_CSS_PROPS_SET.has(prop) &&
						typeof val === "string" &&
						val
					) {
						return unrewrite(val, "value");
					}
					if (typeof val === "function") {
						return new Proxy(val, {
							apply: (fn, that, args) =>
								Reflect_apply(
									fn,
									that === proxy
										? target
										: (client.box.styleTargets.get(that) ?? that),
									args,
								),
						});
					}
					return val;
				},
			});
			client.box.styleTargets.set(proxy, style);
			return proxy;
		};

		client.Intercept(
			class extends GlobalScope {
				@Arguments("Element", "optional CSSOMString?")
				@Returns("CSSStyleDeclaration")
				static getComputedStyle(
					elt: Element,
					pseudoElt?: string | null,
				): CSSStyleDeclaration {
					const raw = Reflect_apply(
						new client.native.window(this).getComputedStyle,
						this,
						pseudoElt === undefined ? [elt] : [elt, pseudoElt],
					);
					return wrapComputedStyle(raw);
				}
			},
		);
	}

	const cssAttributesFor = (kind: string, style: CSSStyleDeclaration) => {
		let cached = cssAttributesByKind.get(kind);
		if (!cached) {
			cached = new _Set<string>();
			collectProtoCssNames(Object_getPrototypeOf(style), cached);
			cssAttributesByKind.set(kind, cached);
		}
		// Blink stores most CSS properties as own properties on each declaration
		// while `cssFloat` lives on CSSStyleDeclaration.prototype; always snapshot
		// own properties once from the first pristine declaration of each kind.
		if (!ownSnapshottedKinds.has(kind)) {
			ownSnapshottedKinds.add(kind);
			const own = Object_getOwnPropertyNames(style);
			for (const name of drain(own)) {
				if (!isIndex(name) && !NON_CSS_DECL_KEYS.has(name)) cached.add(name);
			}
		}

		return cached;
	};

	const wrapStyleDeclaration = (kind: string, style: CSSStyleDeclaration) => {
		const cssAttributes = cssAttributesFor(kind, style);

		/**
		 * One wrapper per underlying function, so `style.setProperty` is the
		 * same object on every read as it is natively. A fresh Proxy per read
		 * makes `el.style.setProperty !== el.style.setProperty`, which is both
		 * a one-expression tell and a break for anything that caches a method.
		 */
		const methods = new _WeakMap<object, any>();

		const isAttribute = (prop: string | symbol) =>
			typeof prop === "string" && cssAttributes.has(prop);

		const wrapper: CSSStyleDeclaration = new Proxy(style, {
			get(target, prop) {
				const value = Reflect_get(target, prop);

				if (isAttribute(prop)) return value ? unrewrite(value, "value") : value;

				if (typeof value === "function") {
					const cached = methods.get(value);
					if (cached) return cached;

					const wrapped = new Proxy(value, {
						apply: (fn, that, args) => {
							const real =
								that === wrapper
									? target
									: (client.box.styleTargets.get(that) ?? that);
							return Reflect_apply(fn, real, args);
						},
					});
					client.box.unproxy.set(
						wrapped,
						client.box.unproxy.get(value) ?? value,
					);
					methods.set(value, wrapped);

					return wrapped;
				}

				return value;
			},

			set(target, prop, value) {
				if (!isAttribute(prop)) return Reflect_set(target, prop, value);

				const css = toCssValue(value);

				// the empty string is the spec's signal to remove the property,
				// not something to rewrite
				const result = Reflect_set(
					target,
					prop,
					css ? rewrite(css, "value") : css,
				);
				touched(target, css);

				return result;
			},

			getOwnPropertyDescriptor(target, prop) {
				const desc = Object_getOwnPropertyDescriptor(target, prop);
				if (!desc || !isAttribute(prop)) return desc;

				if (desc.value) desc.value = unrewrite(desc.value, "value");

				return desc;
			},

			defineProperty(target, prop, desc) {
				if (!isAttribute(prop) || !("value" in desc)) {
					return Reflect_defineProperty(target, prop, desc);
				}

				const css = toCssValue(desc.value);

				const result = Reflect_defineProperty(target, prop, {
					...desc,
					value: css ? rewrite(css, "value") : css,
				});
				touched(target, css);

				return result;
			},
		});
		return wrapper;
	};

	/**
	 *   correct but extremely expensive proxy
	 *
	 *   client.Intercept(class extends GlobalScope {
	 *     @Arguments("Element", "optional CSSOMString?")
	 *     @Returns("CSSStyleDeclaration")
	 *     static getComputedStyle(elt: Element, pseudoElt?: string | null) {
	 *       return wrapStyleDeclaration(
	 *         "CSSStyleProperties",
	 *         nGlobal.getComputedStyle(elt, pseudoElt)
	 *       );
	 *     }
	 *   });
	 */

	/**
	 * Every `style` attribute is `[SameObject, PutForwards=cssText]`, so deduplicate it here
	 *
	 * `PutForwards=cssText` is why none of the interceptors below declare a
	 * setter: writing `el.style = "..."` is defined as writing
	 * `el.style.cssText`, the native setter already does exactly that, and
	 * `Intercept` leaves the half an interceptor doesn't declare alone. The
	 * write then lands on the `cssText` interceptor above, which rewrites it.
	 */
	const inlineStyle = (kind: string, declaration: CSSStyleDeclaration) => {
		let wrapper = client.box.styleDeclarations.get(declaration);
		if (!wrapper) {
			wrapper = wrapStyleDeclaration(kind, declaration);
			client.box.styleDeclarations.set(declaration, wrapper);
			client.box.styleTargets.set(wrapper, declaration);
		}

		return wrapper;
	};

	/** An element's own inline declaration, remembered as belonging to it. */
	const elementStyle = (element: Element, declaration: CSSStyleDeclaration) => {
		client.box.inlineStyleOwners.set(declaration, element);

		return inlineStyle("CSSStyleProperties", declaration);
	};

	/** An element's typed OM view of the same attribute. */
	const elementStyleMap = (element: Element, map: StylePropertyMap) => {
		client.box.inlineStyleOwners.set(map, element);

		return map;
	};

	client.Intercept(
		class extends HTMLElement {
			@Type("CSSStyleProperties")
			get style(): CSSStyleDeclaration {
				return elementStyle(this, super.style);
			}

			@Type("StylePropertyMap")
			get attributeStyleMap(): StylePropertyMap {
				return elementStyleMap(this, super.attributeStyleMap);
			}
		},
	);

	client.Intercept(
		class extends SVGElement {
			@Type("CSSStyleProperties")
			get style(): CSSStyleDeclaration {
				return elementStyle(this, super.style);
			}

			@Type("StylePropertyMap")
			get attributeStyleMap(): StylePropertyMap {
				return elementStyleMap(this, super.attributeStyleMap);
			}
		},
	);

	if ("MathMLElement" in self) {
		client.Intercept(
			class extends MathMLElement {
				@Type("CSSStyleProperties")
				get style(): CSSStyleDeclaration {
					return elementStyle(this, super.style);
				}

				@Type("StylePropertyMap")
				get attributeStyleMap(): StylePropertyMap {
					return elementStyleMap(this, super.attributeStyleMap);
				}
			},
		);
	}

	/**
	 * https://drafts.css-houdini.org/css-typed-om-1/#stylepropertymap - the
	 * typed OM's write half. A string value is parsed as CSS exactly the way
	 * `setProperty`'s is, so it gets the same rewrite; a `CSSStyleValue` was
	 * already rewritten when `CSSStyleValue.parse` built it. The map an
	 * element hands out writes that element's style attribute.
	 */
	if ("StylePropertyMap" in self) {
		// `(property, ...values)` as one array for `Reflect_apply`, since
		// spreading it into the call would run the page-replaceable iteration
		// protocol over values that were just rewritten
		const rewriteArgs = (
			property: string,
			values: (CSSStyleValue | string)[],
		) => {
			const out: (CSSStyleValue | string)[] = [property];
			for (let i = 0; i < values.length; i++) {
				const value = values[i];
				out[i + 1] =
					typeof value === "string" && value ? rewrite(value, "value") : value;
			}

			return out;
		};

		client.Intercept(
			class extends StylePropertyMap {
				@Arguments("USVString", "(CSSStyleValue or USVString)...")
				@Returns("undefined")
				set(property: string, ...values: (CSSStyleValue | string)[]): void {
					Reflect_apply(super.set, this, rewriteArgs(property, values));
					touched(this);
				}

				@Arguments("USVString", "(CSSStyleValue or USVString)...")
				@Returns("undefined")
				append(property: string, ...values: (CSSStyleValue | string)[]): void {
					Reflect_apply(super.append, this, rewriteArgs(property, values));
					touched(this);
				}

				@Arguments("USVString")
				@Returns("undefined")
				delete(property: string): void {
					super.delete(property);
					touched(this, "");
				}

				@Arguments()
				@Returns("undefined")
				clear(): void {
					super.clear();
					touched(this, "");
				}
			},
		);
	}

	// Typed OM readback: keep the proxied URL inside the CSSStyleValue object
	// (so `b.set(p, a.get(p))` never escapes), and unrewrite text serialization.
	if ("CSSStyleValue" in self) {
		client.Intercept(
			class extends CSSStyleValue {
				@Arguments()
				@Returns("DOMString")
				toString(): string {
					const raw = super.toString();
					return raw ? unrewrite(raw, "value") : raw;
				}
			},
		);
	}

	client.Intercept(
		class extends CSSStyleRule {
			@Type("CSSStyleProperties")
			get style(): CSSStyleDeclaration {
				return inlineStyle("CSSStyleProperties", super.style);
			}

			@Arguments("CSSOMString", "optional unsigned long index = 0")
			@Returns("unsigned long")
			insertRule(rule: string, index?: number): number {
				return super.insertRule(
					rewrite(rule, "stylesheet", metaForSheet(super.parentStyleSheet)),
					index,
				);
			}
		},
	);

	client.Intercept(
		class extends CSSPageRule {
			@Type("CSSStyleProperties")
			get style(): CSSStyleDeclaration {
				return inlineStyle("CSSStyleProperties", super.style);
			}
		},
	);

	if ("CSSMarginRule" in self) {
		client.Intercept(
			class extends CSSMarginRule {
				@Type("CSSMarginDescriptors")
				// eslint-disable-next-line scramjet-core/intercept-brand-check -- reads super.style on every path; CSSMarginRule is missing from lib.dom
				get style(): CSSStyleDeclaration {
					return inlineStyle("CSSMarginDescriptors", super.style);
				}
			},
		);
	}

	if ("CSSNestedDeclarations" in self) {
		client.Intercept(
			class extends CSSNestedDeclarations {
				@Type("CSSStyleProperties")
				get style(): CSSStyleDeclaration {
					return inlineStyle("CSSStyleProperties", super.style);
				}
			},
		);
	}

	client.Intercept(
		class extends CSSKeyframeRule {
			@Type("CSSStyleProperties")
			get style(): CSSStyleDeclaration {
				return inlineStyle("CSSStyleProperties", super.style);
			}
		},
	);

	client.Intercept(
		class extends CSSFontFaceRule {
			@Type("CSSFontFaceDescriptors")
			get style(): CSSStyleDeclaration {
				return inlineStyle("CSSFontFaceDescriptors", super.style);
			}
		},
	);

	if ("CSSPositionTryRule" in self) {
		client.Intercept(
			class extends CSSPositionTryRule {
				@Type("CSSPositionTryDescriptors")
				// eslint-disable-next-line scramjet-core/intercept-brand-check -- reads super.style on every path; CSSPositionTryRule is missing from lib.dom
				get style(): CSSStyleDeclaration {
					return inlineStyle("CSSPositionTryDescriptors", super.style);
				}
			},
		);
	}
}
