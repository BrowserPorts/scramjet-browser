import type { ScramjetClient } from "@client/index";
import { initializeCsp } from "@client/csp";

export const order = -100;
export const enabled = (client: ScramjetClient) =>
	!client.flagEnabled("realmExecution");
export default function (client: ScramjetClient) {
	initializeCsp(client);
}
