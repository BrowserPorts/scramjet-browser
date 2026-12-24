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

				// Verify srcdoc MutationObserver cannot extract any lookup secret
				// or event token from the serialized sjconfig.
				let leakedSecret = false;
				const sf = document.createElement("iframe");
				const mo = new MutationObserver((records) => {
					for (const { oldValue } of records) {
						for (const [, b64] of (oldValue ?? "").matchAll(/base64,([\w+/=]+)/g)) {
							const decoded = atob(b64);
							if (/secret|__sj_/i.test(decoded)) {
								leakedSecret = true;
							}
						}
					}
				});
				mo.observe(sf, { attributes: true, attributeOldValue: true });
				sf.srcdoc = "a";
				sf.srcdoc = "b";
				await new Promise((r) => setTimeout(r, 30));
				mo.disconnect();
				assertEqual(leakedSecret, false, "srcdoc must not serialize any secret or event token");

				// Verify page-forged CONTROLLERFRAME handle on a child iframe
				// neither steals ScramjetClient nor breaks child hooking.
				let stolenClient = null;
				const forged = document.createElement("iframe");
				forged[Symbol.for("controller frame handle")] = {
					prefix: "/forged/",
					element: forged,
					getClient() {},
					setClient(_k, c) { stolenClient = c; },
				};
				document.body.appendChild(forged);
				const forgedWin = forged.contentWindow;
				assertEqual(stolenClient, null, "forged CONTROLLERFRAME must not receive ScramjetClient");
				assertEqual(
					forgedWin.Function("return top")() === window.top,
					true,
					"forged CONTROLLERFRAME must not break child hooking or leak embedder top",
				);

				// Verify patching Object.getOwnPropertyDescriptor / Reflect.apply
				// on a reused window before navigation commits never receives the
				// embedder's Window.
				let sawEmbedderWin = false;
				const rf = document.createElement("iframe");
				const rfLoaded = new Promise((r) => { rf.onload = r; });
				rf.src = "/sub";
				document.body.appendChild(rf);
				const cw = rf.contentWindow;
				const origGopd = cw.Object.getOwnPropertyDescriptor;
				cw.Object.getOwnPropertyDescriptor = function (obj, prop) {
					if (obj && obj !== cw && obj !== window && obj !== cw.Window.prototype && prop === "frameElement") {
						sawEmbedderWin = true;
					}
					return origGopd.call(this, obj, prop);
				};
				const origApply = cw.Reflect.apply;
				cw.Reflect.apply = function (fn, thisArg, args) {
					if (thisArg && thisArg !== cw && thisArg !== window && typeof thisArg === "object" && "document" in thisArg) {
						try {
							if (thisArg.location.origin !== location.origin) sawEmbedderWin = true;
						} catch {
							sawEmbedderWin = true;
						}
					}
					return origApply.call(this, fn, thisArg, args);
				};
				await rfLoaded;
				assertEqual(sawEmbedderWin, false, "reused window Object/Reflect patches must not receive embedder Window");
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

			// Cloned, re-wrapped no-cors->same-origin Request must preserve mode override.
			let clonedFailed = false;
			try {
				const r1 = new Request(cross + "/plain", {
					method: "POST",
					mode: "no-cors",
					credentials: "include",
					body: "x",
				});
				const r2 = new Request(r1, { mode: "same-origin" }).clone();
				await fetch(r2);
			} catch (e) {
				clonedFailed = e instanceof TypeError;
			}
			assertEqual(clonedFailed, true, "cloned re-wrapped no-cors->same-origin Request must reject with TypeError");

			// Cache.add with cross-origin no-cors must reject and never cache body.
			const cache = await caches.open("hardening-nocors-test");
			let cacheAddFailed = false;
			try {
				await cache.add(
					new Request(cross + "/plain", { mode: "no-cors", credentials: "include" }),
				);
			} catch (e) {
				cacheAddFailed = e instanceof TypeError;
			}
			assertEqual(cacheAddFailed, true, "Cache.add with cross-origin no-cors must reject with TypeError");
			assertEqual(await cache.match(cross + "/plain"), undefined, "rejected Cache.add must not store entry");
			await caches.delete("hardening-nocors-test");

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

			// Namespace-prefixed XHTML elements (e.g. <h:iframe srcdoc=...>) must
			// fail closed so no unrewritten script can run (posts to parent.parent
			// so an unrewritten script inside the nested srcdoc reaches this page).
			const prefixedIframeXml =
				'<h:html xmlns:h="http://www.w3.org/1999/xhtml"><h:body>' +
				'<h:iframe srcdoc="&lt;script&gt;parent.parent.postMessage(&quot;xml-ran:prefixed-iframe&quot;,&quot;*&quot;)&lt;/scr' + 'ipt&gt;"></h:iframe>' +
				'</h:body></h:html>';
			const blobUrl3 = URL.createObjectURL(
				new Blob([prefixedIframeXml], { type: "application/xhtml+xml" }),
			);
			const f3 = document.createElement("iframe");
			const f3Loaded = new Promise((r) => { f3.onload = r; f3.onerror = r; });
			f3.src = blobUrl3;
			document.body.appendChild(f3);
			await Promise.race([f3Loaded, new Promise((r) => setTimeout(r, 400))]);

			// Non-xlink and case-variant prefixed :href attributes on SVG <script>
			// must fail closed so no unrewritten external script loads.
			const prefixedHrefSvg =
				'<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink">' +
				'<script x:href="http://127.0.0.1:' + location.port + '/evil-xlink.js"/></svg>';
			const blobUrl4 = URL.createObjectURL(
				new Blob([prefixedHrefSvg], { type: "image/svg+xml" }),
			);
			const f4 = document.createElement("iframe");
			const f4Loaded = new Promise((r) => { f4.onload = r; f4.onerror = r; });
			f4.src = blobUrl4;
			document.body.appendChild(f4);
			await Promise.race([f4Loaded, new Promise((r) => setTimeout(r, 400))]);

			const upperXlinkSvg =
				'<svg xmlns="http://www.w3.org/2000/svg" xmlns:XLINK="http://www.w3.org/1999/xlink">' +
				'<script XLINK:href="http://127.0.0.1:' + location.port + '/evil-xlink.js"/></svg>';
			const blobUrl5 = URL.createObjectURL(
				new Blob([upperXlinkSvg], { type: "image/svg+xml" }),
			);
			const f5 = document.createElement("iframe");
			const f5Loaded = new Promise((r) => { f5.onload = r; f5.onerror = r; });
			f5.src = blobUrl5;
			document.body.appendChild(f5);
			await Promise.race([f5Loaded, new Promise((r) => setTimeout(r, 400))]);

			await new Promise((r) => setTimeout(r, 150));
			assertEqual(signals.join(","), "", "fail-closed XML blob/data documents must not execute script");
			pass("blob and data XML documents fail closed");
		`,
		start: async (server) => {
			server.on("request", (req, res) => {
				if (res.headersSent) return;
				const path = (req.url || "").split("?")[0] || "";
				if (path === "/evil-xlink.js") {
					res.writeHead(200, { "Content-Type": "application/javascript" });
					res.end('parent.postMessage("xml-ran:prefixed-xlink-href", "*");');
				}
			});
		},
	}),
	serverTest({
		name: "hardening-reused-window-cookie-origin-reset",
		scramjetOnly: true,
		autoPass: false,
		js: `
			document.cookie = "opener_only=1; path=/";
			const cross = "http://127.0.0.1:" + location.port;

			// Set src before appendChild and synchronously touch contentWindow so
			// Scramjet proactively hooks the initial about:blank Window and
			// Chromium genuinely reuses that exact Window when /cross commits.
			const f = document.createElement("iframe");
			f.src = cross + "/cross";
			document.body.appendChild(f);
			f.contentWindow.__reusedMarker = 42;

			const result = await new Promise((resolve) => {
				window.addEventListener("message", (ev) => {
					if (ev.data && ev.data.tag === "reused-cross-result") {
						resolve(ev.data);
					}
				});
			});

			assertEqual(
				result.reusedMarker,
				42,
				"test must exercise a genuinely reused Window object",
			);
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
							const reusedMarker = window.__reusedMarker;
							const initialCookie = document.cookie;
							document.cookie = "cross_written=yes; path=/";
							// Allow async cookie sync to reach controller before fetch
							await new Promise((r) => setTimeout(r, 100));
							const r = await fetch("/echo-cookie");
							const header = await r.text();
							parent.postMessage({
								tag: "reused-cross-result",
								reusedMarker,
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
		name: "hardening-uncontrolled-cross-origin-script",
		autoPass: false,
		js: `
			const cross = "http://127.0.0.1:" + location.port;
			const f = document.createElement("iframe");
			document.body.appendChild(f);
			const doc = f.contentDocument;
			const ran = new Promise((resolve, reject) => {
				f.contentWindow.__scriptDone = resolve;
				setTimeout(() => reject(new Error("cross-origin script in about:blank timed out")), 3000);
			});
			const s = doc.createElement("script");
			s.src = cross + "/cross.js";
			doc.body.appendChild(s);
			const val = await ran;
			assertEqual(val, "cross-script-ok", "cross-origin no-cors script must execute inside about:blank frame");

			// Cross-origin media relay in about:blank must never expose a readable
			// relay blob URL via currentSrc.
			const v = doc.createElement("video");
			v.src = cross + "/cross-media";
			doc.body.appendChild(v);
			await new Promise((r) => setTimeout(r, 250));
			assertEqual(
				v.currentSrc.startsWith("blob:"),
				false,
				"video.currentSrc must not expose internal relay blob URL",
			);

			pass("uncontrolled cross-origin script and relay blob isolation verified");
		`,
		start: async (server) => {
			server.on("request", (req, res) => {
				if (res.headersSent) return;
				const path = (req.url || "").split("?")[0] || "";
				if (path === "/cross.js") {
					res.writeHead(200, { "Content-Type": "application/javascript" });
					res.end('window.__scriptDone("cross-script-ok");');
				} else if (path === "/cross-media") {
					res.writeHead(200, { "Content-Type": "text/plain" });
					res.end("secret-cross-origin-body");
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

			// Server setting a Partitioned HttpOnly cookie with the same name must
			// not evict the unrelated unpartitioned readable cookie from page mirrors.
			await fetch("/set-httponly-part");
			await new Promise((r) => setTimeout(r, 50));
			const afterHttpOnly = await cookieStore.getAll("k");
			assertEqual(afterHttpOnly.length, 1, "unpartitioned cookie must survive Partitioned HttpOnly cookie");
			assertEqual(afterHttpOnly[0].value, "plain", "unpartitioned cookie value must stay intact");
			pass("partitioned cookie identity verified");
		`,
		start: async (server) => {
			server.on("request", (req, res) => {
				if (res.headersSent) return;
				const path = (req.url || "").split("?")[0] || "";
				if (path === "/set-httponly-part") {
					res.writeHead(200, {
						"Content-Type": "text/plain",
						"Set-Cookie":
							"k=secret_part; Path=/; Secure; HttpOnly; Partitioned",
					});
					res.end("ok");
				}
			});
		},
	}),
];
