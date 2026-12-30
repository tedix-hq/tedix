import { withAuthorization } from "../../orpc-authorization";
import { requireOrgId } from "../../org-scope";
import { taskTedis } from "./proposal-start-helpers";
import { authOs } from "./work-authorization";

const readerOs = authOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Lists the caller's organization's tedis and, of the personal ones, only the caller's own",
		},
		"mcp:work.read",
	),
);

export const listTaskTedisProcedure = readerOs.listTaskTedis.handler(
	({ context }) =>
		taskTedis(
			context,
			requireOrgId(context),
			context.authType === "user" ? context.user?.sub : undefined,
		),
);
