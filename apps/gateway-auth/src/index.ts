/**
 * The MCP gateway's grant check and agent session check, in a Worker of their
 * own. The gateway refuses a call when a check takes longer than four seconds,
 * and new isolates of the much larger API Worker sometimes needed that long to
 * start.
 *
 * The checks and their database access belong to apps/api. This Worker only
 * exposes them to the gateway, and answers nothing else.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import { serveGatewayCheck } from "../../api/src/gateway-checks";

/** Only the MCP gateway is configured to bind this service capability. */
export class GatewayAuthEntrypoint extends WorkerEntrypoint<CloudflareEnv> {
	override fetch(request: Request): Promise<Response> {
		return serveGatewayCheck(request, this.env, this.ctx);
	}
}

/**
 * No public address reaches this Worker. The default entrypoint only reports
 * that it runs; the checks above are for the gateway's binding alone.
 */
export default {
	fetch(request, env) {
		// authz: public liveness only; it names the deployed commit and reads no data.
		return new URL(request.url).pathname === "/health"
			? Response.json(
					{
						status: "ok",
						service: "gateway-auth",
						deployedSha: String(env.GIT_SHA || "unknown"),
					},
					{ headers: { "Cache-Control": "no-store" } },
				)
			: new Response("Not Found", { status: 404 });
	},
} satisfies ExportedHandler<CloudflareEnv>;
