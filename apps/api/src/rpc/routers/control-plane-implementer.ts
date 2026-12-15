import { implement } from "@orpc/server";
import { controlPlaneContract } from "@tedix/api-contract/contracts/control-plane";
import type { BaseContext } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";

export const controlPlaneOs =
	implement(controlPlaneContract).$context<BaseContext>();
export const authedOs = controlPlaneOs.use(withAuth);
