import { ScramjetClient } from "@client/index";
import { Arguments, Returns, Type } from "@client/webidl";

export default function (client: ScramjetClient) {
	const listOf = (that: any): any => client.box.unproxy.get(that) ?? that;

	// https://html.spec.whatwg.org/multipage/common-dom-interfaces.html#domstringlist
	client.Intercept(
		class extends DOMStringList {
			@Type("unsigned long")
			// eslint-disable-next-line scramjet-core/intercept-brand-check -- reaches the native through `listOf(this)`
			get length(): number {
				void new client.native.DOMStringList(listOf(this)).length;
				const origins = client.box.ancestorLists.get(this);
				if (origins !== undefined) return origins.length;

				return super.length;
			}

			@Arguments("unsigned long")
			@Returns("DOMString?")
			// eslint-disable-next-line scramjet-core/intercept-brand-check -- reaches the native through `listOf(this)`
			item(index: number): string | null {
				void new client.native.DOMStringList(listOf(this)).length;
				const origins = client.box.ancestorLists.get(this);
				if (origins !== undefined) {
					return index >= 0 && index < origins.length ? origins[index] : null;
				}

				return super.item(index);
			}

			@Arguments("DOMString")
			@Returns("boolean")
			// eslint-disable-next-line scramjet-core/intercept-brand-check -- reaches the native through `listOf(this)`
			contains(str: string): boolean {
				void new client.native.DOMStringList(listOf(this)).length;
				const origins = client.box.ancestorLists.get(this);
				if (origins !== undefined) {
					for (let i = 0; i < origins.length; i++) {
						if (origins[i] === str) return true;
					}
					return false;
				}

				return super.contains(str);
			}
		},
	);
}
