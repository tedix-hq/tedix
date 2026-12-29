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

	/** The computer that writes a chat reply reads the chat's pictures here. */
	// authz: public the handler accepts only a signed, five-minute ticket for one file of a call that is still running
	app.get("/machines/chat-file", async (c) => {
		const { handleMachineChatFile } =
			await import("../services/machine-chat-files");
		return handleMachineChatFile(c.req.raw, c.env);
	});

	/**
	 * An Attempt calls its assigned model through the organization's key or gateway.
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
