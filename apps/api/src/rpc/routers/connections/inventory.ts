import { AUTHZ } from "../../orpc-authorization";
import { authedOs } from "./policy-resolution";
import { readConnectionsOverview } from "./read-connections-overview";

export const getConnectionsOverview = authedOs.getConnectionsOverview
	.use(AUTHZ.appsRead)
	.handler(({ context, input }) => readConnectionsOverview(context, input));
