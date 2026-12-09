import { basicTest } from "../testcommon.ts";

// Null-prototype object literals (`{ __proto__: null }`), `Object.create(null)`,
// `Object.setPrototypeOf`, `__proto__ = null`, `in`, `Object.hasOwn`, and `delete`
// on the rewriter's wrapped property names (`parent`, `top`, `location`, `eval`).
export default [
	basicTest({
		name: "unsafeprops-null-proto-literal",
		js: `
			const o = { __proto__: null, top: 1, parent: 2, location: "paris", eval: 3 };
			assertEqual(Object.getPrototypeOf(o), null, "literal has null prototype");
			assertEqual(o.top, 1, "read top");
			assertEqual(o.parent, 2, "read parent");
			assertEqual(o.location, "paris", "read location");
			assertEqual(o.eval, 3, "read eval");

			o.top = 10;
			o.parent = 20;
			o.location = "london";
			o.eval = 30;
			assertEqual(o.top, 10, "write/read top");
			assertEqual(o.parent, 20, "write/read parent");
			assertEqual(o.location, "london", "write/read location");
			assertEqual(o.eval, 30, "write/read eval");

			assertDeepEqual(Object.keys(o), ["top", "parent", "location", "eval"], "Object.keys");
			assertDeepEqual(Object.getOwnPropertyNames(o), ["top", "parent", "location", "eval"], "getOwnPropertyNames");
			assertDeepEqual(Reflect.ownKeys(o), ["top", "parent", "location", "eval"], "Reflect.ownKeys");
			assertEqual(JSON.stringify(o), '{"top":10,"parent":20,"location":"london","eval":30}', "JSON.stringify");
			assertEqual("top" in o, true, "in returns true for present key");
			assertEqual(Object.hasOwn(o, "top"), true, "Object.hasOwn true");

			// Empty null-proto literal and dynamic __proto__ expression
			const getNull = () => null;
			const empty = { __proto__: null };
			const dyn = { "__proto__": getNull(), top: 7 };
			assertEqual("top" in empty, false, "in false on empty null-proto literal");
			assertEqual(Object.hasOwn(empty, "top"), false, "hasOwn false on empty null-proto literal");
			empty.top = 42;
			assertEqual(empty.top, 42, "write on empty null-proto literal");
			assertEqual("top" in empty, true, "in true after write");
			assertEqual(Object.hasOwn(empty, "top"), true, "hasOwn true after write");
			assertDeepEqual(Object.keys(empty), ["top"], "keys after write");
			assertEqual(dyn.top, 7, "dynamic __proto__: null literal");
			dyn.parent = 8;
			assertDeepEqual(Object.keys(dyn), ["top", "parent"], "dynamic literal keys");
		`,
	}),
	basicTest({
		name: "unsafeprops-null-proto-delete-and-in",
		js: `
			// Plain object: in + delete + Object.hasOwn
			const plain = {};
			assertEqual("top" in plain, false, "top in {}");
			assertEqual("parent" in plain, false, "parent in {}");
			assertEqual("location" in plain, false, "location in {}");
			assertEqual("eval" in plain, false, "eval in {}");

			plain.top = 1;
			plain.parent = 2;
			plain.location = 3;
			plain.eval = 4;
			assertEqual("top" in plain, true, "top in plain after set");
			assertEqual(delete plain.top, true, "delete plain.top");
			assertEqual("top" in plain, false, "top in plain after delete");
			assertEqual(Object.hasOwn(plain, "top"), false, "hasOwn after delete");
			assertEqual(plain.top, undefined, "read after delete");

			const key = "parent";
			assertEqual(delete plain[key], true, "computed delete plain[key]");
			assertEqual("parent" in plain, false, "parent in plain after computed delete");
			assertEqual(delete plain?.location, true, "optional delete plain?.location");
			assertEqual("location" in plain, false, "location in plain after optional delete");
			assertEqual(delete (plain.eval), true, "parenthesized delete");
			assertEqual("eval" in plain, false, "eval in plain after parenthesized delete");

			// Object.create(null): in + delete + re-assign
			const nul = Object.create(null);
			assertEqual("top" in nul, false, "top in Object.create(null)");
			assertEqual(Object.hasOwn(nul, "top"), false, "hasOwn on Object.create(null)");
			nul.top = 5;
			assertEqual("top" in nul, true, "top in nul after set");
			assertEqual(delete nul.top, true, "delete nul.top");
			assertEqual("top" in nul, false, "top in nul after delete");
			assertEqual(Object.hasOwn(nul, "top"), false, "hasOwn nul after delete");
			assertEqual(nul.top, undefined, "read nul.top after delete");
			// Re-assign after delete must still store under real key, not mangled
			nul.top = 99;
			assertEqual(nul.top, 99, "re-assign after delete on Object.create(null)");
			assertDeepEqual(Object.keys(nul), ["top"], "keys after delete+reassign on Object.create(null)");

			// { __proto__: null } literal: delete + re-assign
			const lit = { __proto__: null, top: 1, parent: 2 };
			assertEqual(delete lit.top, true, "delete lit.top");
			assertEqual("top" in lit, false, "top in lit after delete");
			assertEqual(Object.hasOwn(lit, "top"), false, "hasOwn lit after delete");
			assertEqual(lit.top, undefined, "read lit.top after delete");
			lit.top = 77;
			assertEqual(lit.top, 77, "re-assign after delete on literal");
			assertDeepEqual(Object.keys(lit), ["parent", "top"], "keys after delete+reassign on literal");

			// o.__proto__ = null
			const reparented = { top: 11 };
			reparented.__proto__ = null;
			assertEqual(Object.getPrototypeOf(reparented), null, "reparented proto is null");
			assertEqual(reparented.top, 11, "read reparented.top");
			reparented.parent = 22;
			assertDeepEqual(Object.keys(reparented), ["top", "parent"], "reparented keys");
			assertEqual(delete reparented.top, true, "delete reparented.top");
			assertEqual("top" in reparented, false, "top in reparented after delete");

			// Window and Document membership tests still true
			assertEqual("location" in window, true, "location in window");
			assertEqual("top" in window, true, "top in window");
			assertEqual("parent" in window, true, "parent in window");
			assertEqual("eval" in window, true, "eval in window");
			assertEqual("location" in document, true, "location in document");

			// Proxy has / deleteProperty traps observe real key names
			const seenHas = [];
			const seenDel = [];
			const prox = new Proxy({ top: 1, location: 2 }, {
				has(t, k) { seenHas.push(k); return Reflect.has(t, k); },
				deleteProperty(t, k) { seenDel.push(k); return Reflect.deleteProperty(t, k); },
			});
			assertEqual("top" in prox, true, "proxy has top");
			assertEqual("location" in prox, true, "proxy has location");
			assertEqual(delete prox.top, true, "proxy delete top");
			assertEqual(delete prox["location"], true, "proxy delete computed location");
			assertDeepEqual(seenHas, ["top", "location"], "has trap keys");
			assertDeepEqual(seenDel, ["top", "location"], "deleteProperty trap keys");
		`,
	}),
	basicTest({
		name: "unsafeprops-globals-still-intercepted",
		scramjetOnly: true,
		js: `
			// Verify window.top / window.parent / window.location / window.eval
			// remain properly intercepted, including in multi-shorthand literals.
			assertEqual(window.top, window, "window.top");
			assertEqual(window.parent, window, "window.parent");
			assertEqual(window.location.origin, document.location.origin, "location proxy");
			assertEqual(window.eval("1 + 2"), 3, "window.eval");

			const bag = { __proto__: null, top, parent, location };
			assertEqual(Object.getPrototypeOf(bag), null, "shorthand literal null proto");
			assertEqual(bag.top, window, "shorthand top wrapped");
			assertEqual(bag.parent, window, "shorthand parent wrapped");
			assertEqual(bag.location, window.location, "shorthand location wrapped");
			assertDeepEqual(Object.keys(bag), ["top", "parent", "location"], "shorthand literal keys");
		`,
	}),
	basicTest({
		name: "unsafeprops-engine-null-proto-and-shim-hiding",
		js: `
			// M3: RegExp.prototype.exec / match / matchAll / replace .groups (null-prototype)
			const execRes = /(?<top>hello)-(?<parent>world)/.exec("hello-world");
			assertEqual(Object.getPrototypeOf(execRes.groups), null, "exec groups null proto");
			assertEqual(execRes.groups.top, "hello", "exec groups.top");
			assertEqual(execRes.groups.parent, "world", "exec groups.parent");
			assertEqual("top" in execRes.groups, true, "top in exec groups");
			execRes.groups.top = "updated";
			assertEqual(execRes.groups.top, "updated", "write exec groups.top");
			assertDeepEqual(Object.keys(execRes.groups), ["top", "parent"], "exec groups keys");

			const matchRes = "abc".match(/(?<location>abc)/);
			assertEqual(matchRes.groups.location, "abc", "match groups.location");
			assertEqual(Object.hasOwn(matchRes.groups, "location"), true, "hasOwn match groups.location");

			const allRes = Array.from("x1x2".matchAll(/(?<eval>x\\d)/g));
			assertEqual(allRes[0].groups.eval, "x1", "matchAll[0] groups.eval");
			assertEqual(allRes[1].groups.eval, "x2", "matchAll[1] groups.eval");

			let replaceTop = null;
			"foo".replace(/(?<top>foo)/, (...args) => {
				const groups = args[args.length - 1];
				replaceTop = groups.top;
				return "bar";
			});
			assertEqual(replaceTop, "foo", "replace callback groups.top");

			// M3: Object.groupBy (null-prototype result)
			if (typeof Object.groupBy === "function") {
				const grouped = Object.groupBy(
					[{ k: "top", v: 1 }, { k: "parent", v: 2 }, { k: "location", v: 3 }],
					(item) => item.k,
				);
				assertEqual(Object.getPrototypeOf(grouped), null, "groupBy null proto");
				assertEqual(grouped.top[0].v, 1, "groupBy.top");
				assertEqual(grouped.parent[0].v, 2, "groupBy.parent");
				assertEqual(grouped.location[0].v, 3, "groupBy.location");
				assertDeepEqual(Object.keys(grouped), ["top", "parent", "location"], "groupBy keys");
			}

			// L3: ToPropertyKey coercion and __lookupGetter__/__lookupSetter__ shim hiding
			const sneakyKey = { toString() { return "$scramjet__top"; } };
			assertEqual(Object.hasOwn(Object.prototype, sneakyKey), false, "hasOwn coerces key object");
			assertEqual(Object.prototype.hasOwnProperty.call(Object.prototype, sneakyKey), false, "hasOwnProperty coerces key object");
			assertEqual(Object.getOwnPropertyDescriptor(Object.prototype, sneakyKey), undefined, "gOPD coerces key object");
			assertEqual(Reflect.getOwnPropertyDescriptor(Object.prototype, sneakyKey), undefined, "Reflect.gOPD coerces key object");
			assertEqual(({}).__lookupGetter__("$scramjet__top"), undefined, "__lookupGetter__ hides shim key");
			assertEqual(({}).__lookupSetter__("$scramjet__top"), undefined, "__lookupSetter__ hides shim key");
			assertEqual(({}).__lookupGetter__(sneakyKey), undefined, "__lookupGetter__ coerces key object");
		`,
	}),
];
