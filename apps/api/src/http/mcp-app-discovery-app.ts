import { Hono } from "hono";
import { skipOutputValidation } from "../rpc/orpc";
import { getBySlugWithToolsProcedure } from "../rpc/routers/apps-mcp-discovery";
import { registerCorsAndLimits } from "./cors-and-limits";
import { registerRpcRoutes } from "./rpc-routes";

const app = new Hono<{ Bindings: CloudflareEnv }>();
registerCorsAndLimits(app);
registerRpcRoutes(app, {
	apps: {
		getBySlugWithTools: skipOutputValidation(getBySlugWithToolsProcedure),
	},
});

export default { fetch: app.fetch };
