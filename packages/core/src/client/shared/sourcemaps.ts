import {
	Object_defineProperty,
	Object_hasOwn,
	Number_isSafeInteger,
	TextDecoder_decode,
	Reflect_apply,
	String_indexOf,
	String_replace,
	String_slice,
	String_split,
	String_substring,
} from "@/shared/snapshot";
import { base64ToBytes } from "@/shared/util";
import { ProxyCtx, ScramjetClient } from "@client/index";

enum RewriteType {
	Insert = 0,
	Replace = 1,
}

type Rewrite = {
	start: number;
} & (
	| {
			type: RewriteType.Insert;
			size: number;
	  }
	| {
			type: RewriteType.Replace;
			end: number;
			str: string;
	  }
);

export type SourceMaps = Record<string, Rewrite[]>;

function getEnd(rewrite: Rewrite): number {
	if (rewrite.type === RewriteType.Insert) {
		return rewrite.start + rewrite.size;
	} else if (rewrite.type === RewriteType.Replace) {
		return rewrite.end;
	}
	throw "unreachable";
}

export function registerRewrites(
	client: ScramjetClient,
	buf: string | Uint8Array,
	tag: string,
) {
	// a script rewritten in the service worker carries its map inline as base64,
	// because it can only reach us as source text. one rewritten in this realm
	// hands the buffer over directly
	const sourcemap = typeof buf === "string" ? base64ToBytes(buf) : buf;
	// indexing the bytes directly rather than through a DataView, whose
	// prototype methods the page can replace
	const u32 = (at: number) =>
		(sourcemap[at] |
			(sourcemap[at + 1] << 8) |
			(sourcemap[at + 2] << 16) |
			(sourcemap[at + 3] << 24)) >>>
		0;

	const rewrites: Rewrite[] = [];

	const rewritelen = u32(0);
	let cursor = 4;
	for (let i = 0; i < rewritelen; i++) {
		const start = u32(cursor);
		cursor += 4;
		const size = u32(cursor);
		cursor += 4;

		const type = sourcemap[cursor] as RewriteType;
		cursor += 1;

		if (type == RewriteType.Insert) {
			rewrites[rewrites.length] = { type, start, size };
		} else if (type == RewriteType.Replace) {
			const end = start + size;

			const oldLen = u32(cursor);
			cursor += 4;

			const oldStr = TextDecoder_decode(
				sourcemap.subarray(cursor, cursor + oldLen),
			);

			rewrites[rewrites.length] = { type, start, end, str: oldStr };
			cursor += oldLen;
		}
	}

	client.box.sourcemaps[tag] = rewrites;
}

const SCRAMTAG = "/*scramtag ";

function extractTag(
	fn: string,
	sourcemaps: SourceMaps,
): [string, number, number] | null {
	// every function rewritten will have a scramtag comment
	// it will look like this:
	// function name()[possible whitespace]/*scramtag [index] [tag]*/[possible whitespace]{ ... }
	let searchFrom = 0;
	for (;;) {
		const start = String_indexOf(fn, SCRAMTAG, searchFrom);
		// no scramtag, probably native function or stolen from scramjet
		if (start === -1) return null;

		const end = String_indexOf(fn, "*/", start);
		if (end === -1) {
			return null;
		}

		const tag = String_split(String_substring(fn, start + 2, end), " ");

		if (
			tag.length === 3 &&
			tag[0] === "scramtag" &&
			Number_isSafeInteger(+tag[1]) &&
			Object_hasOwn(sourcemaps, tag[2])
		) {
			return [tag[2], start, +tag[1]];
		}
		searchFrom = end + 2;
	}
}

function doUnrewrite(
	client: ScramjetClient,
	ctx: ProxyCtx<"Function.prototype.toString", "apply">,
) {
	// not `ctx.fn.call`, which looks `call` up on the page-writable
	// Function.prototype
	const stringified: string = Reflect_apply(ctx.fn, ctx.this, []);

	const extracted = extractTag(stringified, client.box.sourcemaps);
	if (!extracted) return ctx.return(stringified);
	const tag = extracted[0];
	const tagOffset = extracted[1];
	const tagStart = extracted[2];

	const fnStart = tagStart - tagOffset;
	const fnEnd = fnStart + stringified.length;
	const rewrites = Object_hasOwn(client.box.sourcemaps, tag)
		? client.box.sourcemaps[tag]
		: undefined;

	if (!rewrites) {
		dbg.warn("failed to get rewrites for tag", tag);

		return ctx.return(stringified);
	}

	let i = 0;
	// skip all rewrites in the file before the fn
	while (i < rewrites.length) {
		if (rewrites[i].start < fnStart) i++;
		else break;
	}

	let end = i;
	while (end < rewrites.length) {
		if (getEnd(rewrites[end]) <= fnEnd) end++;
		else break;
	}
	let newString = "";
	let lastpos = 0;

	// indexed over the range rather than a `slice` to `for...of`: this runs
	// for every `toString` of a rewritten function
	for (; i < end; i++) {
		const rewrite = rewrites[i];
		newString += String_slice(stringified, lastpos, rewrite.start - fnStart);

		if (rewrite.type === RewriteType.Insert) {
			lastpos = rewrite.start + rewrite.size - fnStart;
		} else if (rewrite.type === RewriteType.Replace) {
			newString += rewrite.str;
			lastpos = rewrite.end - fnStart;
		} else {
			throw "unreachable";
		}
	}

	newString += String_slice(stringified, lastpos);
	newString = String_replace(newString, `${SCRAMTAG}${tagStart} ${tag}*/`, "");

	return ctx.return(newString);
}

// Native proxy unwrapping in `Function.prototype.toString` must always run, even when
// sourcemaps are disabled, or every intercepted native renders as `function () { [native code] }`.
// Page-function unrewriting stays gated on `sourcemaps` (and off in realm mode, which never rewrites).
export const enabled = () => true;

export default function (client: ScramjetClient, self: Self) {
	const unrewrites =
		client.flagEnabled("sourcemaps") && !client.flagEnabled("realmExecution");
	// a script rewritten outside the client pushes its own sourcemap
	if (unrewrites) {
		Object_defineProperty(self, client.config.globals.pushsourcemapfn, {
			value: (buf: string | Uint8Array, tag: string) => {
				// const before = performance.now();
				registerRewrites(client, buf, tag);
				// if (client.flagEnabled("rewriterLogs")) {
				// 	dbg.time(client.meta, before, `scramtag parse for ${tag}`);
				// }
			},
			enumerable: false,
			writable: false,
			configurable: false,
		});
	}

	// when we rewrite javascript it will make function.toString leak internals
	// this can lead to double rewrites which is bad
	client.Proxy("Function.prototype.toString", {
		apply(ctx) {
			if (client.box.unproxy.has(ctx.this)) {
				// toString is being called on a proxy of a native function
				// `this` will then be the proxy, which has the wrong [[SourceText]]
				// unproxy so it passes through
				ctx.this = client.box.unproxy.get(ctx.this)!;
				// since we know it's a native function, no need to unrewrite
				return;
			}
			if (!unrewrites) return;
			// const before = performance.now();
			doUnrewrite(client, ctx);
			// dbg.time(client.meta, before, `scramtag unrewrite for ${ctx.fn.name}`);
		},
	});
}
