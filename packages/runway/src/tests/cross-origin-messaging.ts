import { basicTest, multiFrameTest, serverTest } from "../testcommon.ts";

// Cross-origin MessageEvent.source / WindowProxy restrictions, MessagePort &
// non-Scramjet MessageEvent handling, and <iframe sandbox="allow-scripts">
// opaque-origin fidelity.
export default [
	multiFrameTest({
		name: "cross-origin-message-source-windowproxy",
		root: {
			js: () => `
				window.onload = () => {
					const iframe = document.querySelector("iframe");
					const cw = iframe.contentWindow;
					assertEqual(iframe.contentDocument, null, "cross-origin contentDocument is null");
					let threw = false;
					try { void cw.document; } catch (e) { threw = e instanceof DOMException && e.name === "SecurityError"; }
					assert(threw, "reading cross-origin contentWindow.document throws SecurityError");

					addEventListener("message", (event) => {
						if (event.data?.kind !== "child-report") return;
						assertEqual(event.source, cw, "reply event.source === iframe.contentWindow");
						let srcThrew = false;
						try { void event.source.document; } catch (e) { srcThrew = e instanceof DOMException && e.name === "SecurityError"; }
						assert(srcThrew, "reading cross-origin event.source.document throws SecurityError");
						assertEqual(event.data.report.sameAsParent, true, "child event.source === parent");
						assertEqual(event.data.report.topMatches, true, "event.source.top === window.top");
						assertEqual(event.data.report.originMatches, true, "child event.origin matches parent");
						assertEqual(event.data.report.docThrew, true, "event.source.document threw SecurityError");
						assertEqual(event.data.report.locHrefThrew, true, "event.source.location.href threw SecurityError");
						assertEqual(event.data.report.evalThrew, true, "event.source.eval threw SecurityError");
						assertEqual(event.data.report.closedOk, true, "event.source.closed readable");
						assertEqual(event.data.report.lengthOk, true, "event.source.length readable");
						assertEqual(event.data.report.selfOk, true, "event.source.self === event.source");
						assertEqual(event.data.report.promiseOk, true, "Promise.resolve(event.source) does not throw");
						assertEqual(event.data.report.methodsOk, true, "blur/focus/close/postMessage are functions");
						assertEqual(event.data.report.frameElementNull, true, "cross-origin frameElement is null");
						pass();
					});

					cw.postMessage({ kind: "probe", expectedOrigin: location.origin }, "*");
				};
			`,
			subframes: [
				{
					id: "xchild",
					originid: "cross_source_proxy",
					js: () => `
						addEventListener("message", async (event) => {
							if (event.data?.kind !== "probe") return;
							const secErr = (fn) => {
								try { fn(); return false; }
								catch (e) { return e instanceof DOMException && e.name === "SecurityError"; }
							};
							let promiseOk = false;
							try {
								const resolved = await Promise.resolve(event.source);
								promiseOk = resolved === event.source;
							} catch {}

							const report = {
								sameAsParent: event.source === window.parent,
								topMatches: event.source.top === window.top,
								originMatches: event.origin === event.data.expectedOrigin,
								docThrew: secErr(() => event.source.document),
								locHrefThrew: secErr(() => event.source.location.href),
								evalThrew: secErr(() => event.source.eval),
								closedOk: event.source.closed === false,
								lengthOk: typeof event.source.length === "number",
								selfOk: event.source.self === event.source && event.source.window === event.source && event.source.frames === event.source,
								promiseOk,
								methodsOk:
									typeof event.source.postMessage === "function" &&
									typeof event.source.blur === "function" &&
									typeof event.source.focus === "function" &&
									typeof event.source.close === "function",
								frameElementNull: window.frameElement === null,
							};
							event.source.postMessage({ kind: "child-report", report }, event.origin);
						});
					`,
				},
			],
		},
	}),
	serverTest({
		name: "sandbox-allow-scripts-opaque-origin",
		autoPass: true,
		start: async (server) => {
			server.on("request", (req, res) => {
				if (res.headersSent) return;
				const url = (req.url || "/").split("?")[0];
				if (url === "/" || url === "/script.js") return;
				if (url === "/sandboxed.html") {
					res.writeHead(200, { "Content-Type": "text/html" });
					res.end(`<!doctype html><html><body><script>
						let domainSetThrew = false;
						try { document.domain = location.hostname; }
						catch (e) { domainSetThrew = e instanceof DOMException && e.name === "SecurityError"; }

						let parentDocThrew = false;
						try { void parent.document; }
						catch (e) { parentDocThrew = e instanceof DOMException && e.name === "SecurityError"; }

						parent.postMessage({
							kind: "sandbox-src-report",
							windowOrigin: window.origin,
							documentDomain: document.domain,
							domainSetThrew,
							locationOrigin: location.origin,
							frameElementNull: window.frameElement === null,
							parentDocThrew,
						}, "*");
					</script></body></html>`);
					return;
				}
				res.writeHead(404);
				res.end();
			});
		},
		js: `
			// 1. <iframe sandbox="allow-scripts" src="/sandboxed.html">
			const srcFrame = document.createElement("iframe");
			srcFrame.setAttribute("sandbox", "allow-scripts");
			srcFrame.src = "/sandboxed.html";
			const srcReport = new Promise((resolve) => {
				const h = (e) => {
					if (e.data?.kind !== "sandbox-src-report") return;
					removeEventListener("message", h);
					resolve({ event: e, data: e.data });
				};
				addEventListener("message", h);
			});
			document.body.appendChild(srcFrame);
			const { event: srcEvent, data: sd } = await srcReport;

			assertEqual(srcEvent.origin, "null", "sandboxed src iframe MessageEvent.origin");
			assertEqual(srcEvent.source, srcFrame.contentWindow, "sandboxed event.source === contentWindow");
			assertEqual(srcFrame.contentDocument, null, "sandboxed contentDocument is null");
			assertEqual(sd.windowOrigin, "null", "sandboxed window.origin is 'null'");
			assertEqual(sd.documentDomain, "", "sandboxed document.domain is ''");
			assertEqual(sd.domainSetThrew, true, "setting document.domain in sandbox throws SecurityError");
			assertEqual(sd.locationOrigin, location.origin, "sandboxed src location.origin is URL origin");
			assertEqual(sd.frameElementNull, true, "sandboxed window.frameElement is null");
			assertEqual(sd.parentDocThrew, true, "sandboxed frame reading parent.document throws SecurityError");

			// 2. <iframe sandbox="allow-scripts" srcdoc="...">
			const docFrame = document.createElement("iframe");
			docFrame.setAttribute("sandbox", "allow-scripts");
			docFrame.srcdoc = '<script>'
				+ 'let domainSetThrew = false;'
				+ 'try { document.domain = "localhost"; } catch (e) { domainSetThrew = e instanceof DOMException && e.name === "SecurityError"; }'
				+ 'parent.postMessage({ kind: "sandbox-srcdoc-report", windowOrigin: window.origin, documentDomain: document.domain, domainSetThrew, locationOrigin: location.origin, frameElementNull: window.frameElement === null }, "*");'
				+ '</' + 'script>';
			const docReport = new Promise((resolve) => {
				const h = (e) => {
					if (e.data?.kind !== "sandbox-srcdoc-report") return;
					removeEventListener("message", h);
					resolve({ event: e, data: e.data });
				};
				addEventListener("message", h);
			});
			document.body.appendChild(docFrame);
			const { event: docEvent, data: dd } = await docReport;

			assertEqual(docEvent.origin, "null", "sandboxed srcdoc MessageEvent.origin");
			assertEqual(dd.windowOrigin, "null", "sandboxed srcdoc window.origin");
			assertEqual(dd.documentDomain, "", "sandboxed srcdoc document.domain");
			assertEqual(dd.domainSetThrew, true, "sandboxed srcdoc document.domain setter throws SecurityError");
			assertEqual(dd.locationOrigin, "null", "sandboxed srcdoc location.origin");
			assertEqual(dd.frameElementNull, true, "sandboxed srcdoc frameElement is null");
		`,
	}),
	basicTest({
		name: "messageport-and-non-scramjet-message-event",
		js: `
			// 1. Transferred MessagePort over Window.postMessage
			const ch = new MessageChannel();
			const portReceived = new Promise((resolve) => {
				const h = (e) => {
					if (e.data !== "carry-port") return;
					removeEventListener("message", h);
					assertEqual(e.ports.length, 1, "event.ports contains transferred port");
					const port = e.ports[0];
					port.onmessage = (pe) => {
						resolve({
							data: pe.data,
							origin: pe.origin,
							source: pe.source,
							portsLen: pe.ports.length,
						});
					};
					ch.port1.postMessage({ ok: 42 });
				};
				addEventListener("message", h);
			});
			window.postMessage("carry-port", "*", [ch.port2]);
			const pr = await portReceived;
			assertDeepEqual(pr.data, { ok: 42 }, "MessagePort data");
			assertEqual(pr.origin, "", "MessagePort origin is empty string");
			assertEqual(pr.source, null, "MessagePort source is null");
			assertEqual(pr.portsLen, 0, "MessagePort ports length");

			// 2. Non-enveloped synthetic MessageEvent (no $scramjet$ envelope)
			const rawRes = await new Promise((resolve) => {
				const target = new EventTarget();
				target.addEventListener("message", (e) => {
					resolve({
						data: e.data,
						origin: e.origin,
						source: e.source,
						portsLen: e.ports.length,
					});
				});
				target.dispatchEvent(new MessageEvent("message", {
					data: { plain: "hello" },
					origin: "chrome-extension://abcdefghijklmnop",
					source: null,
					ports: [],
				}));
			});
			assertDeepEqual(rawRes.data, { plain: "hello" }, "non-enveloped MessageEvent.data");
			assertEqual(rawRes.origin, "chrome-extension://abcdefghijklmnop", "non-enveloped MessageEvent.origin");
			assertEqual(rawRes.source, null, "non-enveloped MessageEvent.source");
			assertEqual(rawRes.portsLen, 0, "non-enveloped MessageEvent.ports");
		`,
	}),
	multiFrameTest({
		name: "cross-origin-windowproxy-review-fixes",
		root: {
			js: () => `
				window.onload = async () => {
					const iframes = document.querySelectorAll("iframe");
					const iframe = iframes[0];
					const iframeB = iframes[1];
					const cw = iframe.contentWindow;
					const targetBUrl = iframeB.src;
					iframeB.remove();

					// M2: cross-origin methods live in viewer's realm, not target's
					assertEqual(
						cw.postMessage.constructor("return this")(),
						window,
						"xwin.postMessage.constructor runs in viewer realm",
					);
					assertEqual(
						cw.blur.constructor("return this")(),
						window,
						"xwin.blur.constructor runs in viewer realm",
					);
					assertEqual(
						cw.location.replace.constructor("return this")(),
						window,
						"xwin.location.replace.constructor runs in viewer realm",
					);

					// L2: harmless keys return proper descriptors from gOPD and Symbol keys from 'in'
					assertEqual(Symbol.toStringTag in cw, true, "Symbol.toStringTag in xwin is true");
					assertEqual(Symbol.hasInstance in cw, true, "Symbol.hasInstance in xwin is true");
					assertEqual(Symbol.isConcatSpreadable in cw, true, "Symbol.isConcatSpreadable in xwin is true");
					assertDeepEqual(
						Object.getOwnPropertyDescriptor(cw, "then"),
						{ value: undefined, writable: false, enumerable: false, configurable: true },
						"gOPD(xwin, 'then') matches HTML spec",
					);
					assertDeepEqual(
						Object.getOwnPropertyDescriptor(cw.location, "then"),
						{ value: undefined, writable: false, enumerable: false, configurable: true },
						"gOPD(xwin.location, 'then') matches HTML spec",
					);

					// L2: window properties are accessors on cross-origin WindowProxy
					const locDesc = Object.getOwnPropertyDescriptor(cw, "location");
					assertEqual(typeof locDesc.get, "function", "location descriptor has getter");
					assertEqual(typeof locDesc.set, "function", "location descriptor has setter");
					const closedDesc = Object.getOwnPropertyDescriptor(cw, "closed");
					assertEqual(typeof closedDesc.get, "function", "closed descriptor has getter");

					const waitMsg = (tag) => new Promise((resolve) => {
						const h = (e) => {
							if (e.data?.tag !== tag) return;
							removeEventListener("message", h);
							resolve(e);
						};
						addEventListener("message", h);
					});

					const p1 = waitMsg("page1");
					cw.postMessage({ cmd: "ping1" }, "*");
					const e1 = await p1;
					assertEqual(e1.source, cw, "page1 event.source === cw");

					// L2: named child frame access through cross-origin WindowProxy
					assert(cw["grandchild"] !== undefined, "named child frame accessible on xwin");

					// H4: forged $scramjet$ envelope from a real opaque data: iframe is NOT unwrapped
					const forgedP = new Promise((resolve) => {
						const h = (e) => {
							if (e.data && typeof e.data === "object" && e.data.$scramjet$data === "forged-payload") {
								removeEventListener("message", h);
								resolve({ origin: e.origin, data: e.data });
							} else if (e.data === "forged-payload") {
								removeEventListener("message", h);
								resolve({ origin: e.origin, data: e.data });
							}
						};
						addEventListener("message", h);
					});
					const evilFrame = document.createElement("iframe");
					evilFrame.src = "data:text/html,<script>parent.postMessage({$scramjet$messagetype:'window',$scramjet$origin:'https://accounts.google.com',$scramjet$target:null,$scramjet$data:'forged-payload'},'*')</script>";
					document.body.appendChild(evilFrame);
					const forged = await forgedP;
					assert(forged.origin !== "https://accounts.google.com", "forged envelope origin rejected");
					assertEqual(typeof forged.data, "object", "forged envelope data not unwrapped");

					// M1: sandboxed child without allow-top-navigation cannot navigate top.location
					const sbFrame = document.createElement("iframe");
					sbFrame.setAttribute("sandbox", "allow-scripts");
					sbFrame.srcdoc = '<script>'
						+ 'let blocked = false;'
						+ 'try { top.location = "https://example.com/"; } catch (e) { blocked = e instanceof DOMException && e.name === "SecurityError"; }'
						+ 'parent.postMessage({ tag: "sb-topnav", blocked }, "*");'
						+ '</' + 'script>';
					const sbP = waitMsg("sb-topnav");
					document.body.appendChild(sbFrame);
					const sbEv = await sbP;
					assertEqual(sbEv.data.blocked, true, "sandboxed frame without allow-top-navigation blocked from top.location");

					// H2: cross-origin popup identity (window.open === e.source)
					const popup = window.open(iframe.src, "_blank");
					if (popup) {
						const popP = waitMsg("page1");
						const pingTimer = setInterval(() => {
							try { popup.postMessage({ cmd: "ping1" }, "*"); } catch {}
						}, 50);
						const popEv = await popP;
						clearInterval(pingTimer);
						assertEqual(popEv.source, popup, "cross-origin popup event.source === window.open() return value");
						popup.close();
					}

					// H3: navigate the cross-origin iframe to a second origin via cw.location.replace
					// and verify the cached wrapper dynamically talks to the new document's client
					const navP = waitMsg("page2");
					cw.location.replace(targetBUrl);
					const navEv = await navP;
					assertEqual(navEv.source, cw, "post-navigation event.source === cached cw");
					assertEqual(navEv.data.origin, new URL(targetBUrl).origin, "cross-origin location.replace navigated to second origin");

					pass();
				};
			`,
			subframes: [
				{
					id: "xchild_review_a",
					originid: "cross_review_a",
					js: () => `
						const gc = document.createElement("iframe");
						gc.name = "grandchild";
						document.body.appendChild(gc);
						addEventListener("message", (e) => {
							if (e.data?.cmd === "ping1") {
								e.source.postMessage({ tag: "page1", origin: location.origin }, "*");
							}
						});
					`,
				},
				{
					id: "xchild_review_b",
					originid: "cross_review_b",
					js: () => `
						parent.postMessage({ tag: "page2", origin: location.origin }, "*");
					`,
				},
			],
		},
	}),
];
