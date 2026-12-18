/**
 * oRPC Tedi Approvals Router
 * Human-in-the-loop approval queue for tedi governance
 *
 * REST Endpoints:
 * POST   /tedi-approvals                  - Create approval request (internal/service)
 * GET    /tedi-approvals                  - List approval requests (user auth)
 * GET    /tedi-approvals/{id}             - Get approval request (user auth)
 * POST   /tedi-approvals/{id}/resolve     - Resolve approval request (user auth)
 */

import { implement } from "@orpc/server";
import { tediApprovalsContract } from "@tedix/api-contract/contracts/tedi-approvals";
import type { BaseContext } from "../orpc";
import { cancelProcedure, clearExpiredProcedure } from "./tedi-approval-cancel";
import { createApprovalProcedure } from "./tedi-approval-create";
import {
	dismissExecutionProcedure,
	retryExecutionProcedure,
} from "./tedi-approval-execution";
import {
	getByIdProcedure,
	getProvenanceProcedure,
	getReviewManifestProcedure,
	listApprovalsProcedure,
} from "./tedi-approval-reads";
import { resolveApprovalProcedure } from "./tedi-approval-resolve";
import { resolveReviewManifestProcedure } from "./tedi-approval-resolve-manifest";
import {
	endBrowserLoginSessionProcedure,
	getBrowserLoginSessionProcedure,
	getBrowserTakeoverStatusProcedure,
} from "./tedi-browser-login";
import {
	createProvisionalOutcomeProcedure,
	listProvisionalOutcomesProcedure,
	promoteProvisionalOutcomeProcedure,
	requestProvisionalOutcomePromotionProcedure,
	rollbackProvisionalOutcomeProcedure,
} from "./tedi-provisional-outcomes";

const approvalsOs = implement(tediApprovalsContract).$context<BaseContext>();

export const tediApprovalsContractRouter = approvalsOs.router({
	getBrowserTakeoverStatus: getBrowserTakeoverStatusProcedure,
	getBrowserLoginSession: getBrowserLoginSessionProcedure,
	endBrowserLoginSession: endBrowserLoginSessionProcedure,
	createProvisionalOutcome: createProvisionalOutcomeProcedure,
	listProvisionalOutcomes: listProvisionalOutcomesProcedure,
	requestProvisionalOutcomePromotion:
		requestProvisionalOutcomePromotionProcedure,
	promoteProvisionalOutcome: promoteProvisionalOutcomeProcedure,
	rollbackProvisionalOutcome: rollbackProvisionalOutcomeProcedure,
	create: createApprovalProcedure,
	list: listApprovalsProcedure,
	getById: getByIdProcedure,
	getReviewManifest: getReviewManifestProcedure,
	getProvenance: getProvenanceProcedure,
	resolveReviewManifest: resolveReviewManifestProcedure,
	resolve: resolveApprovalProcedure,
	retryExecution: retryExecutionProcedure,
	dismissExecution: dismissExecutionProcedure,
	cancel: cancelProcedure,
	clearExpired: clearExpiredProcedure,
});
