import { implement } from "@orpc/server";
import { kernelRuntimeContract } from "@tedix/api-contract/contracts/kernel-runtime";
import { type BaseContext } from "../../orpc";
import { withoutPrivateHomeRunCosts } from "../../orpc-authorization";
import { withAuth } from "../../orpc-forwarded-identity";

export const kernelRuntimeOs = implement(
	kernelRuntimeContract,
).$context<BaseContext>();

export const authed = kernelRuntimeOs
	.use(withAuth)
	.use(withoutPrivateHomeRunCosts);
