import { rewriteBlob, unrewriteBlob } from "@rewriters/url";
import { ScramjetClient } from "@client/index";
import {
	String_indexOf,
	String_startsWith,
	String_substring,
} from "@/shared/snapshot";
import { Arguments, Returns } from "@client/webidl";

export default function (client: ScramjetClient, self: Self) {
	const nativeSetTimeout = new client.native.window(self).setTimeout;

	client.Intercept(
		class extends URL {
			@Arguments("(Blob or MediaSource)")
			@Returns("DOMString")
			static createObjectURL(obj: Blob | MediaSource): string {
				const url = super.createObjectURL(obj);
				if (!String_startsWith(url, "blob:")) return url;

				return rewriteBlob(url, client.context, client.meta);
			}

			@Arguments("DOMString")
			@Returns("undefined")
			static revokeObjectURL(url: string): void {
				// natively this never throws: anything that is not one of this
				// page's blob URLs is ignored
				let real = url;
				let revokedKey: string | null = null;
				if (String_startsWith(url, "blob:")) {
					const hash = String_indexOf(url, "#");
					revokedKey = hash === -1 ? url : String_substring(url, 0, hash);
					client.box.revokedBlobs.add(revokedKey);
					try {
						real = unrewriteBlob(url, client.context, client.meta);
					} catch {
						// not a URL after "blob:", which the native ignores too
					}
				}

				// Delay native revocation briefly so in-flight SW fetches complete,
				// while rejecting new string fetches immediately via `revokedBlobs`.
				const keyToClear = revokedKey;
				nativeSetTimeout(() => {
					if (keyToClear !== null) client.box.revokedBlobs.delete(keyToClear);
					super.revokeObjectURL(real);
				}, 1000);
			}
		},
	);
}
