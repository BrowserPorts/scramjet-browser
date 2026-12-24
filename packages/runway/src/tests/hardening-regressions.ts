import { serverTest } from "../testcommon.ts";

export default [
	serverTest({
		name: "hardening-client-registry-isolated",
		autoPass: false,
		js: `
			assertEqual(
				window[Symbol.for("scramjet client global")],
				undefined,
				"client global symbol must not be published",
			);

			let leakedFromWeakMap = false;
			const origGet = WeakMap.prototype.get;
			WeakMap.prototype.get = function (k) {
				const v = origGet.call(this, k);
				if (v && typeof v === "object" && ("box" in v || "nativeStore" in v)) {
					leakedFromWeakMap = true;
				}
				return v;
			};

			let leakedFromBubbles = false;
			Object.defineProperty(Object.prototype, "bubbles", {
				configurable: true,
				get() {
					if (this && typeof this === "object" && "detail" in this) {
						const d = this.detail;
						if (d && typeof d === "object" && ("t" in d || "c" in d || "s" in d)) {
							leakedFromBubbles = true;
						}
					}
					return false;
				},
			});

			let leakedFromDetail = false;
			const origDetail = Object.getOwnPropertyDescriptor(
				CustomEvent.prototype,
				"detail",
			);
			Object.defineProperty(CustomEvent.prototype, "detail", {
				configurable: true,
				get() {
					const val = origDetail.get.call(this);
					if (val && typeof val === "object" && ("t" in val || "c" in val || "s" in val)) {
						leakedFromDetail = true;
					}
					return val;
				},
			});

			try {
				void document.referrer;
				const f = document.createElement("iframe");
				const loaded = new Promise((r) => { f.onload = r; });
				f.src = "/sub";
				document.body.appendChild(f);
				void f.contentWindow;
				await loaded;
				void f.contentWindow.document.referrer;
			} finally {
				WeakMap.prototype.get = origGet;
				delete Object.prototype.bubbles;
				if (origDetail) Object.defineProperty(CustomEvent.prototype, "detail", origDetail);
			}

			assertEqual(leakedFromWeakMap, false, "WeakMap.prototype.get must not observe ScramjetClient");
			assertEqual(leakedFromBubbles, false, "Object.prototype.bubbles must not observe lookup secret");
			assertEqual(leakedFromDetail, false, "CustomEvent.prototype.detail must not observe lookup detail");
			pass("client registry isolated");
		`,
		start: async (server) => {
			server.on("request", (req, res) => {
				if (res.headersSent) return;
				const path = (req.url || "").split("?")[0] || "";
				if (path === "/sub") {
					res.writeHead(200, { "Content-Type": "text/html" });
					res.end("<!doctype html><body>sub</body>");
				}
			});
		},
	}),
	serverTest({
		name: "hardening-cors-xhr-and-same-origin",
		autoPass: false,
		js: `
			const cross = "http://127.0.0.1:" + location.port;

			const xhrReq = (url, withCreds) => new Promise((resolve) => {
				const x = new XMLHttpRequest();
				x.withCredentials = withCreds;
				x.open("GET", url);
				x.onload = () => resolve({ ok: true, status: x.status, body: x.responseText });
				x.onerror = () => resolve({ ok: false, status: x.status });
				x.send();
			});

			const xhrBlocked = await xhrReq(cross + "/plain", false);
			assertEqual(xhrBlocked.ok, false, "cross-origin XHR without ACAO must fail");

			const xhrCredBlocked = await xhrReq(cross + "/plain", true);
			assertEqual(xhrCredBlocked.ok, false, "credentialed cross-origin XHR without ACAO must fail");

			const xhrAllowed = await xhrReq(cross + "/acao-star", false);
			assertEqual(xhrAllowed.ok, true, "cross-origin XHR with ACAO:* must succeed");
			assertEqual(xhrAllowed.body, "star-ok", "cross-origin XHR body");

			let sameOriginFailed = false;
			try {
				await fetch(cross + "/acao-star", { mode: "same-origin", credentials: "include" });
			} catch (e) {
				sameOriginFailed = e instanceof TypeError;
			}
			assertEqual(sameOriginFailed, true, "cross-origin fetch mode=same-origin must reject with TypeError");

			// Stale no-cors POST Request re-wrapped as cors must still enforce CORS.
			let rewrappedFailed = false;
			try {
				const r1 = new Request(cross + "/plain", {
					method: "POST",
					mode: "no-cors",
					body: "payload",
				});
				const r2 = new Request(r1, { mode: "cors" });
				await fetch(r2);
			} catch (e) {
				rewrappedFailed = e instanceof TypeError;
			}
			assertEqual(rewrappedFailed, true, "re-wrapped no-cors->cors POST Request must enforce CORS");

			const getRewrapped = new Request(new Request("/same", { method: "GET" }), { mode: "cors" });
			const sameRes = await fetch(getRewrapped);
			assertEqual(await sameRes.text(), "same-ok", "same-origin re-wrapped GET Request succeeds");

			pass("CORS enforcement verified");
		`,
		start: async (server) => {
			server.on("request", (req, res) => {
				if (res.headersSent) return;
				const path = (req.url || "").split("?")[0] || "";
				if (path === "/plain") {
					res.writeHead(200, { "Content-Type": "text/plain" });
					res.end("secret-plain");
				} else if (path === "/acao-star") {
					res.writeHead(200, {
						"Content-Type": "text/plain",
						"Access-Control-Allow-Origin": "*",
					});
					res.end("star-ok");
				} else if (path === "/same") {
					res.writeHead(200, { "Content-Type": "text/plain" });
					res.end("same-ok");
				}
			});
		},
	}),
	serverTest({
		name: "hardening-blob-data-xml-fail-closed",
		scramjetOnly: true,
		autoPass: false,
		js: `
			const signals = [];
			window.addEventListener("message", (ev) => {
				if (typeof ev.data === "string" && ev.data.startsWith("xml-ran:")) {
					signals.push(ev.data);
				}
			});

			const xmlWithQuotedGtDoctype =
				'<!DOCTYPE html SYSTEM "a>b" [ <!ENTITY x "1"> ]>' +
				'<html xmlns="http://www.w3.org/1999/xhtml"><body>' +
				'<script>parent.postMessage("xml-ran:blob", "*");</scr' + 'ipt>' +
				'</body></html>';

			const blobUrl = URL.createObjectURL(
				new Blob([xmlWithQuotedGtDoctype], { type: "application/xhtml+xml" }),
			);
			const f1 = document.createElement("iframe");
			const f1Loaded = new Promise((r) => { f1.onload = r; f1.onerror = r; });
			f1.src = blobUrl;
			document.body.appendChild(f1);
			await Promise.race([f1Loaded, new Promise((r) => setTimeout(r, 400))]);

			const xmlData =
				'<!DOCTYPE html [ <!ENTITY y "2"> ]>' +
				'<html xmlns="http://www.w3.org/1999/xhtml"><body>' +
				'<script>parent.postMessage("xml-ran:data", "*");</scr' + 'ipt>' +
				'</body></html>';
			const f2 = document.createElement("iframe");
			const f2Loaded = new Promise((r) => { f2.onload = r; f2.onerror = r; });
			f2.src = "data:application/xhtml+xml," + encodeURIComponent(xmlData);
			document.body.appendChild(f2);
			await Promise.race([f2Loaded, new Promise((r) => setTimeout(r, 400))]);

			await new Promise((r) => setTimeout(r, 150));
			assertEqual(signals.join(","), "", "fail-closed XML blob/data documents must not execute script");
			pass("blob and data XML documents fail closed");
		`,
		start: async () => {},
	}),
	serverTest({
		name: "hardening-reused-window-cookie-origin-reset",
		scramjetOnly: true,
		autoPass: false,
		js: `
			document.cookie = "opener_only=1; path=/";
			const cross = "http://127.0.0.1:" + location.port;

			const f = document.createElement("iframe");
			document.body.appendChild(f);
			// Proactively hook the initial about:blank window in the parent bundle
			// before navigating it to a different logical origin.
			void f.contentWindow.document;

			const result = await new Promise((resolve) => {
				window.addEventListener("message", (ev) => {
					if (ev.data && ev.data.tag === "reused-cross-result") {
						resolve(ev.data);
					}
				});
				f.src = cross + "/cross";
			});

			assertEqual(
				result.initialCookie.includes("opener_only"),
				false,
				"reused window navigated cross-origin must not see opener cookies",
			);
			assertEqual(
				result.serverSawCrossCookie,
				true,
				"cross-origin reused window must write cookies through a fresh channel bound to its own origin",
			);
			pass("reused window cookie origin reset verified");
		`,
		start: async (server) => {
			server.on("request", (req, res) => {
				if (res.headersSent) return;
				const path = (req.url || "").split("?")[0] || "";
				if (path === "/cross") {
					res.writeHead(200, { "Content-Type": "text/html" });
					res.end(`<!doctype html><script>
						(async () => {
							const initialCookie = document.cookie;
							document.cookie = "cross_written=yes; path=/";
							// Allow async cookie sync to reach controller before fetch
							await new Promise((r) => setTimeout(r, 50));
							const r = await fetch("/echo-cookie");
							const header = await r.text();
							parent.postMessage({
								tag: "reused-cross-result",
								initialCookie,
								serverSawCrossCookie: header.includes("cross_written=yes"),
							}, "*");
						})();
					</script>`);
				} else if (path === "/echo-cookie") {
					res.writeHead(200, { "Content-Type": "text/plain" });
					res.end(String(req.headers.cookie || ""));
				}
			});
		},
	}),
	serverTest({
		name: "hardening-partitioned-cookie-identity",
		hostname: "part.example",
		autoPass: false,
		js: `
			await cookieStore.set({ name: "k", value: "plain", path: "/", partitioned: false });
			await cookieStore.set({ name: "k", value: "part", path: "/", partitioned: true });
			const allBefore = await cookieStore.getAll("k");
			assertEqual(allBefore.length, 2, "partitioned and unpartitioned cookies keep distinct identities");
			await cookieStore.delete({ name: "k", path: "/", partitioned: true });
			const allAfter = await cookieStore.getAll("k");
			assertEqual(allAfter.length, 1, "deleting partitioned cookie must not delete unpartitioned cookie");
			assertEqual(allAfter[0].value, "plain", "remaining cookie must be the unpartitioned one");
			pass("partitioned cookie identity verified");
		`,
		start: async () => {},
	}),
];
