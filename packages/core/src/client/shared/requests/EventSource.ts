import { iswindow } from "@client/entry";
import { ScramjetClient } from "@client/index";
import { Constructor, Type } from "@client/webidl";
import { readEventSourceInit } from "@client/helpers";
import { Object_setPrototypeOf, Reflect_construct } from "@/shared/snapshot";

export const enabled = (client: ScramjetClient, self: Self) =>
	"EventSource" in self;

export default function (client: ScramjetClient) {
	client.Intercept(
		class extends EventSource {
			// https://html.spec.whatwg.org/multipage/server-sent-events.html#the-eventsource-interface
			@Constructor("USVString", "optional EventSourceInit")
			static konstructor(url: string, eventSourceInitDict?: EventSourceInit) {
				const { withCredentials } = readEventSourceInit(eventSourceInitDict);
				const rewritten = client.rewriteUrl(url, {
					mode: "cors",
					credentials: withCredentials ? "include" : undefined,
				});

				const controlled =
					iswindow && !client.isControlled ? client.controlledClient() : null;
				if (controlled) {
					const ControlledES = new controlled.native.window(controlled.global)
						.EventSource;
					const newTarget = client.activeNewTarget;
					const es =
						typeof newTarget === "function"
							? Reflect_construct(
									ControlledES,
									[rewritten, { withCredentials }],
									newTarget,
								)
							: new ControlledES(rewritten, { withCredentials });
					if (
						typeof newTarget !== "function" ||
						typeof newTarget.prototype !== "object" ||
						newTarget.prototype === null
					) {
						Object_setPrototypeOf(es, this.prototype);
					}

					return es;
				}

				return new this(rewritten, { withCredentials });
			}

			@Type("USVString")
			get url(): string {
				return client.unrewriteUrl(super.url);
			}
		},
	);
}
