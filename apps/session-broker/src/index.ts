import {
	durableObjectNamespace,
	durableObjectIdFromString,
} from "@tedix/worker-kit/durable-objects";
import { WorkerEntrypoint } from "cloudflare:workers";
import { authorize } from "./authorize";
import { brokerOrigins, noStoreHeaders } from "./broker-response";
import type { BrokerEnv } from "./env";
import { consumeOutboundCallback } from "./outbound-connect";
import { OUTBOUND_CALLBACK_PATH } from "./session-constants";
import { createTediConsoleSession } from "./tedi-console";

const AUTHORIZE_PATH = "/tedix/session/authorize";
const HEALTH_PATH = "/tedix/session/health";

export default {
	async fetch(request: Request, env: BrokerEnv): Promise<Response> {
		const url = new URL(request.url);
		let brokerOrigin: string;
		try {
			brokerOrigin = brokerOrigins(env).brokerOrigin;
		} catch {
			return new Response("Session broker misconfigured\n", { status: 503 });
		}
		if (url.origin !== brokerOrigin) {
			return new Response("Not Found\n", {
				status: 404,
				headers: noStoreHeaders(),
			});
		}
		// authz: tedi JWT plus an administrator-owned console grant, checked by the API.
		if (url.pathname === "/tedix/session/tedi")
			return createTediConsoleSession(request, env.API_SERVICE);
		// authz: public — release health contains only status and the source commit SHA.
		if (url.pathname === HEALTH_PATH) {
			return Response.json({
				status: "ok",
				deployedSha: String(env.GIT_SHA || "unknown"),
			});
		}
		// authz: public — central-login authorize endpoint: the auth flow itself. It verifies the signed intent reference and rotates the Descope refresh cookie before granting anything.
		if (url.pathname === AUTHORIZE_PATH) {
			return authorize(request, env);
		}
		if (url.pathname === OUTBOUND_CALLBACK_PATH && request.method === "GET") {
			return consumeOutboundCallback(url, env, brokerOrigin);
		}
		return new Response("Not Found\n", {
			status: 404,
			headers: {
				"Cache-Control": "no-store",
				"Content-Type": "text/plain; charset=utf-8",
				"X-Content-Type-Options": "nosniff",
			},
		});
	},
} satisfies ExportedHandler<BrokerEnv>;

/** Internal operator binding only. Never returns sign-in records. */
export class IntentStoreInspection extends WorkerEntrypoint<BrokerEnv> {
	async inspect(id: string) {
		const ns = this.env.SESSION_INTENTS;
		return durableObjectNamespace(ns, this.env)
			.get(durableObjectIdFromString(ns, this.env, id))
			.inspectBaseline();
	}
}
export { SessionIntentOwner } from "./intent-owner";
export { SessionRotationOwner } from "./rotation-owner";
export {
	CliSessionBroker,
	CmsSessionBroker,
	DocsSessionBroker,
	OsSessionBroker,
} from "./surface-brokers";
