import { WorkerEntrypoint } from "cloudflare:workers";
import { bindMcpServicePrincipal } from "./service-principal";
import { serveFetch } from "./worker-fetch";

/** Only the MCP Worker is configured to bind this service capability. */
export class McpEntrypoint extends WorkerEntrypoint<CloudflareEnv> {
	override fetch(request: Request): Promise<Response> {
		bindMcpServicePrincipal(request);
		// This append only enqueues. Skip loading the general API and waiting
		// on Postgres schema readiness for a write that uses neither.
		if (
			request.method === "POST" &&
			new URL(request.url).pathname === "/rpc/audit/appendChangeRecord" &&
			this.env.CORE_WRITE_FREEZE !== "1"
		) {
			return import("./rpc/gateway-change-record-append").then(
				({ serveGatewayChangeRecordAppend }) =>
					serveGatewayChangeRecordAppend(request, this.env),
			);
		}
		return serveFetch(request, this.env, this.ctx);
	}
}
