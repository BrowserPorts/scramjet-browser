// Regression tests for Round 1 JS rewriter bug and escape fixes

// 1. new obj[key]() must rewrite obj
function testNewComputed() {
	new top["Function"]("return 1")();
	new parent["Object"]();
	let leak;
	new (leak = location)["constructor"]();
}

// 2. Private field LHS must walk base expression
class PrivClass {
	#p = 0;
	test() {
		let l;
		(l = location, this).#p = 1;
		for ((l = location, this).#p of [1]) {}
		return l;
	}
}

// 3. Destructuring rest non-identifier target must not panic
function testRestNoPanic(obj) {
	const holder = {};
	({ a: holder.a, ...holder.rest } = obj);
	const arr = [];
	({ ...arr[0] } = obj);
}

// 4. Shorthand binding default, computed key, renamed var key, array patterns, rest params
function testDestructuringEscapes(selfObj, obj) {
	const { location: l0 = top } = {};
	const { location = top } = {};
	const { ["location"]: c1 } = selfObj;
	let c2;
	({ ["location"]: c2 } = selfObj);
	const { [location.href]: c3 } = obj;
	var { location: renamed } = selfObj;
	const [{ location: arrLoc }] = [selfObj];
	const [arrDef = location.href] = [];
	let a;
	[a = parent] = [];
	const fn1 = ({ location: l } = window) => l.href;
	const fn2 = (...[p = top]) => p;
	const fn3 = () => 1;
	const fn4 = () => selfObj.location;
	return [l0, location, c1, c2, c3, renamed, arrLoc, arrDef, a, fn1, fn2, fn3, fn4];
}

// 5. Single-statement if/else var destructuring cleanup & for-of break/continue
function testControlFlowCleanup(cond, obj, arr) {
	if (cond) var { ...r1 } = obj; else cond = false;
	for (var { ...r2 } of arr) break;
	for (var { ...r3 } of arr) continue;
	for (var { ...r4 } of arr);
	for (var { ...r5 } of arr) {
		let r5inner = 1;
		void r5inner;
	}
	return [r1, r2, r3, r4, r5];
}

// 6. Location assignment operators
function testLocationOps() {
	let location = "a";
	location = "b";
	location += "c";
	location ||= "d";
	location ??= "e";
	location &&= "f";
	return location;
}

// 7. eval & import with whitespace/comments, parenthesized eval, typeof/delete
function testEvalAndUnary(o) {
	eval ("1 + 1");
	eval /* ( */ ("2 + 2");
	(eval)("3 + 3");
	eval();
	typeof (top);
	delete location;
	with (o) {
		delete top;
	}
}

// 8. super property reads, calls, eval, updates, and assignments
class Base {
	get top() { return "base"; }
	set top(v) { this._v = v; }
	eval(x) { return x; }
}
class Derived extends Base {
	test(k) {
		const a = super.top;
		const b = super[k];
		const c = super.eval("1");
		super.top = 2;
		super.top++;
		super.location = "x";
		return [a, b, c];
	}
}

// 9. Non-ASCII sourcemap offsets
function testUnicode() {
	const s = "café 🚀 日本語";
	return [s, location.href];
}

// 10. Destructuring assignment evaluation order (dependent defaults & abrupt completion)
function testDestructuringOrder(boom) {
	let location = 1;
	let seen;
	[location, seen = location] = [2];
	let seenObj;
	({ location, b: seenObj = location } = { location: 3 });
	try {
		[location, seen = boom()] = [4];
	} catch {}
	return [location, seen, seenObj];
}
