import type { Hono } from "hono";

export function registerMachineRoutes(app: Hono<{ Bindings: CloudflareEnv }>) {
	/**
	 * A machine opens its connection for tool calls here. Outside the `/rpc/*`
	 * and `/v1/*` rate limits on purpose: one upgrade stays open for hours.
	 */
	// authz: public the handler accepts only a signed, one-minute ticket that a checked claim returned
	app.get("/machines/connect", async (c) => {
		const { handleMachineConnect } =
			await import("../services/machine-connection-route");
		return handleMachineConnect(c.req.raw, c.env);
	});

	/**
	 * A runner Attempt routed to one of the organization's gateways calls its
	 * model here, as OpenAI Chat Completions.
	 */
	// authz: public the handler accepts only a signed Attempt gateway key and checks the live Attempt on every call
	app.all("/work-attempts/gateway/v1/*", async (c) => {
		const { handleAttemptGatewayRequest } =
			await import("../services/attempt-gateway-relay");
		return handleAttemptGatewayRequest(c.req.raw, c.env, (work) =>
			c.executionCtx.waitUntil(work),
		);
	});
}
