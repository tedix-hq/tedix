import { Hono } from "hono";
import { verifyHumanMcpGrantContract } from "../rpc/routers/verify-human-mcp-grant";
import { registerCorsAndLimits } from "./cors-and-limits";
import { registerRpcRoutes } from "./rpc-routes";

const app = new Hono<{ Bindings: CloudflareEnv }>();
registerCorsAndLimits(app);
registerRpcRoutes(app, {
	organizations: { verifyMultiOrgMcpGrant: verifyHumanMcpGrantContract },
});

export default { fetch: app.fetch };
