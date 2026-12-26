import { withQuotedReadsWithheld } from "../orpc-authorization";
/** Shared oRPC implementers for the learning feedback router modules. */
import { implement } from "@orpc/server";
import { learningFeedbackContract } from "@tedix/api-contract/contracts/learning-feedback";
import type { BaseContext } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";

export const learningFeedbackOs = implement(
	learningFeedbackContract,
).$context<BaseContext>();
export const authed = learningFeedbackOs
	.use(withAuth)
	.use(withQuotedReadsWithheld);
