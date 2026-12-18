import { implement } from "@orpc/server";
import { machinesContract } from "@tedix/api-contract/contracts/machines";
import type { BaseContext } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";

export const machinesOs = implement(machinesContract)
	.$context<BaseContext>()
	.use(withAuth);
