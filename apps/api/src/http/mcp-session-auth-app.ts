import { Hono } from "hono";
import { resolveSessionAuth } from "../rpc/resolve-external-agent-session-auth";
import { registerCorsAndLimits } from "./cors-and-limits";
import { registerRpcRoutes } from "./rpc-routes";

const app = new Hono<{ Bindings: CloudflareEnv }>();
registerCorsAndLimits(app);
registerRpcRoutes(app, {
	externalAgentIdentity: { resolveSessionAuth },
});

export default { fetch: app.fetch };
