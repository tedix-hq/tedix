import { implement } from "@orpc/server";
import { dispatcherHealthContract } from "@tedix/api-contract/contracts/dispatcher-health";
import { type BaseContext } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";

export const os = implement(dispatcherHealthContract)
	.$context<BaseContext>()
	.use(withAuth);
