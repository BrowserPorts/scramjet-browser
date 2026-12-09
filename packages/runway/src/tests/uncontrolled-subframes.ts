import { serverTest } from "../testcommon.ts";
import { WebSocketServer } from "ws";

// 1x1 transparent PNG
const PIXEL_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
	"base64",
);

// Uncontrolled about:blank and nested srcdoc subframes have no service worker
// controller in Chromium. Every network API and subresource element inside
// them must still route through the proxy and reach the upstream server rather
// than escaping to the proxy host origin.
export default [
	serverTest({
		name: "uncontrolled-about-blank-network-apis",
		autoPass: true,
		start: async (server) => {
			let beaconBody: string | null = null;
			const wss = new WebSocketServer({ server, path: "/ws" });
			wss.on("connection", (socket) => {
				socket.on("message", (msg) => {
					socket.send("ws-echo:" + msg.toString());
				});
			});

			server.on("request", (req, res) => {
				if (res.headersSent) return;
				const url = (req.url || "/").split("?")[0];
				if (url === "/" || url === "/script.js") return;

				if (url === "/api/echo") {
					let body = "";
					req.on("data", (chunk) => (body += chunk));
					req.on("end", () => {
						res.writeHead(200, {
							"Content-Type": "application/json",
							"X-Custom-Echo": "from-upstream",
						});
						res.end(
							JSON.stringify({
								method: req.method,
								body,
								header: req.headers["x-test-req"] ?? null,
							}),
						);
					});
					return;
				}
				if (url === "/api/beacon") {
					let body = "";
					req.on("data", (chunk) => (body += chunk));
					req.on("end", () => {
						beaconBody = body;
						res.writeHead(204);
						res.end();
					});
					return;
				}
				if (url === "/api/beacon-check") {
					res.writeHead(200, { "Content-Type": "text/plain" });
					res.end(beaconBody ?? "");
					return;
				}
				if (url === "/api/sse") {
					res.writeHead(200, {
						"Content-Type": "text/event-stream",
						"Cache-Control": "no-cache",
					});
					res.write("data: hello-sse\n\n");
					return;
				}
				if (url === "/api/script.js") {
					res.writeHead(200, { "Content-Type": "application/javascript" });
					res.end("window.__classicLoaded = location.origin;");
					return;
				}
				if (url === "/api/mod.mjs") {
					res.writeHead(200, { "Content-Type": "application/javascript" });
					res.end("window.__moduleLoaded = import.meta.url;");
					return;
				}
				if (url === "/api/pixel.png") {
					res.writeHead(200, { "Content-Type": "image/png" });
					res.end(PIXEL_PNG);
					return;
				}
				if (url === "/api/style.css") {
					res.writeHead(200, { "Content-Type": "text/css" });
					res.end("#styled { color: rgb(12, 34, 56); }");
					return;
				}
				res.writeHead(404);
				res.end();
			});
		},
		js: `
			const blank = document.createElement("iframe");
			document.body.appendChild(blank);
			const w = blank.contentWindow;
			const d = blank.contentDocument;
			const baseOrigin = location.origin;

			// 1. fetch() GET + POST + Response realm & headers
			const getRes = await w.fetch("/api/echo");
			assert(getRes instanceof w.Response, "fetch returns frame-realm Response");
			assert(getRes.headers instanceof w.Headers, "response.headers is frame-realm Headers");
			assertEqual(getRes.status, 200, "fetch GET status");
			assertEqual(getRes.url, baseOrigin + "/api/echo", "fetch response.url unrewritten");
			assertEqual(getRes.headers.get("x-custom-echo"), "from-upstream", "fetch custom header");
			const postRes = await w.fetch("/api/echo", {
				method: "POST",
				headers: { "X-Test-Req": "blank-post" },
				body: "payload-123",
			});
			const postJson = await postRes.json();
			assertEqual(postJson.method, "POST", "fetch POST method");
			assertEqual(postJson.body, "payload-123", "fetch POST body");
			assertEqual(postJson.header, "blank-post", "fetch POST header");

			// 2. XMLHttpRequest
			const xhrResult = await new Promise((resolve, reject) => {
				const xhr = new w.XMLHttpRequest();
				assert(xhr instanceof w.XMLHttpRequest, "xhr instanceof frame XMLHttpRequest");
				xhr.open("POST", "/api/echo");
				xhr.setRequestHeader("X-Test-Req", "blank-xhr");
				xhr.onload = () => resolve({
					status: xhr.status,
					url: xhr.responseURL,
					hdr: xhr.getResponseHeader("x-custom-echo"),
					json: JSON.parse(xhr.responseText),
				});
				xhr.onerror = () => reject(new Error("xhr failed"));
				xhr.send("xhr-body");
			});
			assertEqual(xhrResult.status, 200, "xhr status");
			assertEqual(xhrResult.url, baseOrigin + "/api/echo", "xhr responseURL");
			assertEqual(xhrResult.hdr, "from-upstream", "xhr custom response header");
			assertEqual(xhrResult.json.body, "xhr-body", "xhr POST body");
			assertEqual(xhrResult.json.header, "blank-xhr", "xhr request header");

			// 3. navigator.sendBeacon
			const queued = w.navigator.sendBeacon("/api/beacon", "beacon-from-blank");
			assertEqual(queued, true, "sendBeacon queued");
			let seenBeacon = "";
			for (let i = 0; i < 20 && !seenBeacon; i++) {
				await new Promise((r) => setTimeout(r, 100));
				seenBeacon = await (await w.fetch("/api/beacon-check")).text();
			}
			assertEqual(seenBeacon, "beacon-from-blank", "sendBeacon reached upstream server");

			// 4. EventSource
			const sseMsg = await new Promise((resolve, reject) => {
				const es = new w.EventSource("/api/sse");
				assert(es instanceof w.EventSource, "es instanceof frame EventSource");
				assertEqual(es.url, baseOrigin + "/api/sse", "EventSource.url");
				es.onmessage = (e) => { es.close(); resolve(e.data); };
				es.onerror = () => { es.close(); reject(new Error("EventSource failed")); };
			});
			assertEqual(sseMsg, "hello-sse", "EventSource received message");

			// 5. Dynamic classic <script src> and module <script type="module" src>
			await new Promise((resolve, reject) => {
				const s = d.createElement("script");
				s.src = "/api/script.js";
				assertEqual(s.src, baseOrigin + "/api/script.js", "script.src reflects site URL");
				s.onload = () => resolve(true);
				s.onerror = () => reject(new Error("classic script failed"));
				d.head.appendChild(s);
			});
			assertEqual(w.__classicLoaded, "null", "classic script ran in about:blank realm");

			await new Promise((resolve, reject) => {
				const s = d.createElement("script");
				s.type = "module";
				s.src = "/api/mod.mjs";
				s.onload = () => resolve(true);
				s.onerror = () => reject(new Error("module script failed"));
				d.head.appendChild(s);
			});
			assertEqual(w.__moduleLoaded, baseOrigin + "/api/mod.mjs", "module script import.meta.url");

			// 6. Dynamic <img src> and new Image()
			const img = new w.Image();
			await new Promise((resolve, reject) => {
				img.onload = () => resolve(true);
				img.onerror = () => reject(new Error("img failed"));
				img.src = "/api/pixel.png";
			});
			assertEqual(img.src, baseOrigin + "/api/pixel.png", "img.src reflects site URL");
			assertEqual(img.naturalWidth, 1, "img loaded real pixel");

			// 7. Dynamic <link rel="stylesheet" href>
			const target = d.createElement("div");
			target.id = "styled";
			d.body.appendChild(target);
			await new Promise((resolve, reject) => {
				const link = d.createElement("link");
				link.rel = "stylesheet";
				link.href = "/api/style.css";
				assertEqual(link.href, baseOrigin + "/api/style.css", "link.href reflects site URL");
				link.onload = () => resolve(true);
				link.onerror = () => reject(new Error("stylesheet failed"));
				d.head.appendChild(link);
			});
			assertEqual(w.getComputedStyle(target).color, "rgb(12, 34, 56)", "stylesheet applied");

			// 8. WebSocket with relative URL from about:blank
			const wsEcho = await new Promise((resolve, reject) => {
				const ws = new w.WebSocket("/ws");
				ws.onopen = () => ws.send("ping-blank");
				ws.onmessage = (e) => { ws.close(); resolve(e.data); };
				ws.onerror = () => reject(new Error("WebSocket failed"));
			});
			assertEqual(wsEcho, "ws-echo:ping-blank", "WebSocket relative URL from about:blank");
		`,
	}),
	serverTest({
		name: "uncontrolled-srcdoc-inside-about-blank-requests",
		autoPass: true,
		start: async (server) => {
			server.on("request", (req, res) => {
				if (res.headersSent) return;
				const url = (req.url || "/").split("?")[0];
				if (url === "/" || url === "/script.js") return;
				if (url === "/api/hello") {
					res.writeHead(200, { "Content-Type": "text/plain" });
					res.end("from-nested-srcdoc");
					return;
				}
				if (url === "/api/sub.js") {
					res.writeHead(200, { "Content-Type": "application/javascript" });
					res.end("window.__subScriptRan = true;");
					return;
				}
				if (url === "/api/dot.png") {
					res.writeHead(200, { "Content-Type": "image/png" });
					res.end(PIXEL_PNG);
					return;
				}
				res.writeHead(404);
				res.end();
			});
		},
		js: `
			// Create an about:blank iframe, and inside IT create a srcdoc iframe
			// that loads parsed subresources and runs fetch() + XHR.
			const blank = document.createElement("iframe");
			document.body.appendChild(blank);
			const bd = blank.contentDocument;

			const inner = bd.createElement("iframe");
			const done = new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("nested srcdoc timed out")), 10000);
				window.addEventListener("message", (e) => {
					if (e.data && e.data.tag === "nested-srcdoc-done") {
						clearTimeout(timer);
						resolve(e.data);
					}
				});
			});
			inner.srcdoc = '<!doctype html><html><head>'
				+ '<script src="/api/sub.js"></' + 'script>'
				+ '</head><body>'
				+ '<img id="dot" src="/api/dot.png">'
				+ '<script>'
				+ '(async () => {'
				+ '  const fText = await (await fetch("/api/hello")).text();'
				+ '  const xText = await new Promise((res, rej) => {'
				+ '    const x = new XMLHttpRequest();'
				+ '    x.open("GET", "/api/hello");'
				+ '    x.onload = () => res(x.responseText);'
				+ '    x.onerror = () => rej("xhr-err");'
				+ '    x.send();'
				+ '  });'
				+ '  const t0 = Date.now();'
				+ '  const img = document.getElementById("dot");'
				+ '  while ((!window.__subScriptRan || img.naturalWidth !== 1) && Date.now() - t0 < 5000) {'
				+ '    await new Promise(r => setTimeout(r, 25));'
				+ '  }'
				+ '  parent.parent.postMessage({ tag: "nested-srcdoc-done", fText, xText, sub: !!window.__subScriptRan, imgW: img.naturalWidth }, "*");'
				+ '})();'
				+ '</' + 'script></body></html>';
			bd.body.appendChild(inner);

			const result = await done;
			assertEqual(result.fText, "from-nested-srcdoc", "nested srcdoc fetch");
			assertEqual(result.xText, "from-nested-srcdoc", "nested srcdoc XHR");
			assertEqual(result.sub, true, "nested srcdoc parsed <script src>");
			assertEqual(result.imgW, 1, "nested srcdoc parsed <img src>");
		`,
	}),
	serverTest({
		name: "uncontrolled-relay-order-srcset-subclass-and-clones",
		autoPass: true,
		start: async (server) => {
			let docSelfFetches = 0;
			server.on("request", (req, res) => {
				if (res.headersSent) return;
				const url = (req.url || "/").split("?")[0];
				if (url === "/" || url === "/script.js") return;
				if (url === "/api/slow-a.js") {
					setTimeout(() => {
						res.writeHead(200, { "Content-Type": "application/javascript" });
						res.end(
							'window.__order = (window.__order || []); window.__order.push("a");',
						);
					}, 120);
					return;
				}
				if (url === "/api/fast-b.js") {
					res.writeHead(200, { "Content-Type": "application/javascript" });
					res.end(
						'window.__order = (window.__order || []); window.__order.push("b");',
					);
					return;
				}
				if (url === "/api/pixel.png") {
					res.writeHead(200, { "Content-Type": "image/png" });
					res.end(PIXEL_PNG);
					return;
				}
				if (url === "/api/sse-origin") {
					res.writeHead(200, {
						"Content-Type": "text/event-stream",
						"Cache-Control": "no-cache",
					});
					res.write("data: sse-ok\n\n");
					return;
				}
				if (url === "/api/echo") {
					res.writeHead(200, {
						"Content-Type": "text/plain",
						"X-Relay": "yes",
					});
					res.end("ok");
					return;
				}
				if (url === "/api/doc-check") {
					res.writeHead(200, { "Content-Type": "text/plain" });
					res.end(String(docSelfFetches));
					return;
				}
				docSelfFetches++;
				res.writeHead(404);
				res.end();
			});
		},
		js: `
			const blank = document.createElement("iframe");
			document.body.appendChild(blank);
			const w = blank.contentWindow;
			const d = blank.contentDocument;
			const baseOrigin = location.origin;

			// 1. H1: Relayed <script src> preserves execution order even when a.js is slower than b.js
			const s1 = d.createElement("script");
			s1.async = false;
			s1.src = "/api/slow-a.js";
			const s2 = d.createElement("script");
			s2.async = false;
			s2.src = "/api/fast-b.js";
			const bothLoaded = Promise.all([
				new Promise((res, rej) => { s1.onload = res; s1.onerror = rej; }),
				new Promise((res, rej) => { s2.onload = res; s2.onerror = rej; }),
			]);
			d.head.appendChild(s1);
			d.head.appendChild(s2);
			await bothLoaded;
			assertDeepEqual(Array.from(w.__order), ["a", "b"], "relayed scripts execute in order");

			// 2. M5: <img srcset> in uncontrolled doc strips srcset and falls back cleanly to relayed src
			const srcsetImg = d.createElement("img");
			srcsetImg.setAttribute("srcset", "/api/pixel.png 1x, /api/pixel.png 2x");
			await new Promise((res, rej) => {
				srcsetImg.onload = res;
				srcsetImg.onerror = () => rej(new Error("srcset img failed"));
				srcsetImg.src = "/api/pixel.png";
				d.body.appendChild(srcsetImg);
			});
			assertEqual(srcsetImg.naturalWidth, 1, "img with srcset loaded via relayed src");
			assertEqual(srcsetImg.getAttribute("srcset"), "/api/pixel.png 1x, /api/pixel.png 2x", "srcset mirror preserved");

			// 3. M7: cloneNode() of relayed <img> re-relays cleanly after original blob was revoked
			const baseImg = d.createElement("img");
			await new Promise((res, rej) => {
				baseImg.onload = res;
				baseImg.onerror = () => rej(new Error("base img failed"));
				baseImg.src = "/api/pixel.png";
				d.body.appendChild(baseImg);
			});
			const clonedImg = baseImg.cloneNode(false);
			await new Promise((res, rej) => {
				if (clonedImg.complete && clonedImg.naturalWidth === 1) return res(true);
				clonedImg.onload = res;
				clonedImg.onerror = () => rej(new Error("cloned img failed"));
				d.body.appendChild(clonedImg);
			});
			assertEqual(clonedImg.naturalWidth, 1, "cloned img re-relayed cleanly");

			// 4. M9: XMLHttpRequest and EventSource subclass prototypes preserved + EventSource MessageEvent.origin
			class CustomXHR extends w.XMLHttpRequest {
				tag() { return "xhr-sub"; }
			}
			const subXhr = new CustomXHR();
			assert(subXhr instanceof CustomXHR, "subXhr instanceof CustomXHR");
			assert(subXhr instanceof w.XMLHttpRequest, "subXhr instanceof XMLHttpRequest");
			assertEqual(subXhr.tag(), "xhr-sub", "subXhr subclass method");
			const subXhrText = await new Promise((res, rej) => {
				subXhr.open("GET", "/api/echo");
				subXhr.onload = () => res(subXhr.responseText);
				subXhr.onerror = () => rej(new Error("subXhr failed"));
				subXhr.send();
			});
			assertEqual(subXhrText, "ok", "subXhr request succeeded");

			class CustomES extends w.EventSource {
				label() { return "es-sub"; }
			}
			const esRes = await new Promise((res, rej) => {
				const subEs = new CustomES("/api/sse-origin");
				assert(subEs instanceof CustomES, "subEs instanceof CustomES");
				assert(subEs instanceof w.EventSource, "subEs instanceof EventSource");
				assertEqual(subEs.label(), "es-sub", "subEs subclass method");
				subEs.onmessage = (e) => {
					subEs.close();
					res({ data: e.data, origin: e.origin });
				};
				subEs.onerror = () => { subEs.close(); rej(new Error("subEs failed")); };
			});
			assertEqual(esRes.data, "sse-ok", "subEs received data");
			assertEqual(esRes.origin, baseOrigin, "EventSource MessageEvent.origin matches stream origin");

			// 5. L4: Relayed fetch Response headers are immutable
			const relRes = await w.fetch("/api/echo");
			let hdrMutThrew = false;
			try {
				relRes.headers.set("x-mutated", "1");
			} catch (e) {
				hdrMutThrew = e instanceof w.TypeError || e instanceof TypeError;
			}
			assertEqual(hdrMutThrew, true, "relayed response headers.set throws TypeError");
		`,
	}),
];
