import { getClient, ScramjetClient } from "@client/index";
import { Type } from "@client/webidl";

export default function (client: ScramjetClient, _self: Self) {
	const ownerFor = (doc: Document): ScramjetClient | null => {
		const view = new client.native.Document(doc).defaultView;
		if (!view) return null;
		return (
			getClient(doc) ??
			client.box.documents.get(doc) ??
			client.box.globals.get(view as Self) ??
			client
		);
	};

	client.Intercept(
		class extends Document {
			@Type("USVString")
			get cookie(): string {
				void super.cookie;
				const owner = ownerFor(this);
				if (!owner) return "";
				if (owner.sandboxedOrigin) {
					throw client.errors.domException("SecurityError", {
						get: "cookie",
						on: "Document",
						detail:
							"The document is sandboxed and lacks the 'allow-same-origin' flag.",
					});
				}
				const jar = owner.context.cookieJar;

				return jar.getDocumentCookie
					? jar.getDocumentCookie({ url: owner.url })
					: jar.getCookies(owner.url, true);
			}
			@Type("USVString")
			set cookie(value: string) {
				void super.cookie;
				const owner = ownerFor(this);
				if (!owner) return;
				if (owner.sandboxedOrigin) {
					throw client.errors.domException("SecurityError", {
						set: "cookie",
						on: "Document",
						detail:
							"The document is sandboxed and lacks the 'allow-same-origin' flag.",
					});
				}
				const jar = owner.context.cookieJar;
				const result = jar.setDocumentCookie
					? jar.setDocumentCookie({ url: owner.url, cookie: value })
					: jar.setCookies(value, owner.url, true);
				// a store that settles later settles on its own: `document.cookie`
				// is synchronous, and its failure is not the page's
				if (result && typeof (result as Promise<unknown>).then === "function")
					(result as Promise<unknown>).then(undefined, () => undefined);
				owner.init.sendSetCookie([
					{
						url: owner.url,
						cookie: value,
					},
				]);
			}
		},
	);
}
