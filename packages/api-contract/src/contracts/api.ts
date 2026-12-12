import "@orpc/openapi/extensions/route";
import { oc } from "@orpc/contract";
import { ROUTERS } from "../utils/contract-routers";

// Only the typed client contract carries the version prefix. Tool projection
// and the public document use the original routes, relative to their server.
export const apiContract = oc.route({ prefix: "/v1" }).router(ROUTERS);
export type ApiContract = typeof apiContract;
