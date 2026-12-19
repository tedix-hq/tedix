import { oc } from "@orpc/contract";
import { baseErrors } from "../errors";
import { connectionEvidenceProcedures } from "./connections-evidence";
import { connectionGrantsProcedures } from "./connections-grants";
import { connectionProvidersProcedures } from "./connections-providers";
import { connectionTokensProcedures } from "./connections-tokens";

export const connectionsContract = oc
	.route({ tags: ["connections"], prefix: "/connections" })
	.errors(baseErrors)
	.router({
		...connectionGrantsProcedures,
		...connectionProvidersProcedures,
		...connectionTokensProcedures,
		...connectionEvidenceProcedures,
	});

export type ConnectionsContract = typeof connectionsContract;
