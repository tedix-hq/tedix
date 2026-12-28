/**
 * oRPC Tedi Approvals Router
 * Human-in-the-loop approval queue for tedi governance
 *
 * REST Endpoints:
 * POST   /tedi-approvals                  - Create approval request (internal/service)
 * GET    /tedi-approvals                  - List approval requests (user auth)
 * GET    /tedi-approvals/{id}             - Get approval request (user auth)
 * POST   /tedi-approvals/{id}/resolve     - Resolve approval request (user auth)
 *
 * Each route loads when it is first called, so listing approvals on a new API
 * instance does not also evaluate their execution.
 */

import { implement } from "@orpc/server";
import { tediApprovalsContract } from "@tedix/api-contract/contracts/tedi-approvals";
import { deferred } from "../deferred";
import type { BaseContext } from "../orpc";

const approvalsOs = implement(tediApprovalsContract).$context<BaseContext>();

export const tediApprovalsContractRouter = approvalsOs.router({
	getBrowserTakeoverStatus: deferred(
		async () =>
			(await import("./tedi-browser-login")).getBrowserTakeoverStatusProcedure,
	),
	getBrowserLoginSession: deferred(
		async () =>
			(await import("./tedi-browser-login")).getBrowserLoginSessionProcedure,
	),
	endBrowserLoginSession: deferred(
		async () =>
			(await import("./tedi-browser-login")).endBrowserLoginSessionProcedure,
	),
	createProvisionalOutcome: deferred(
		async () =>
			(await import("./tedi-provisional-outcomes"))
				.createProvisionalOutcomeProcedure,
	),
	listProvisionalOutcomes: deferred(
		async () =>
			(await import("./tedi-provisional-outcomes"))
				.listProvisionalOutcomesProcedure,
	),
	requestProvisionalOutcomePromotion: deferred(
		async () =>
			(await import("./tedi-provisional-outcomes"))
				.requestProvisionalOutcomePromotionProcedure,
	),
	promoteProvisionalOutcome: deferred(
		async () =>
			(await import("./tedi-provisional-outcomes"))
				.promoteProvisionalOutcomeProcedure,
	),
	rollbackProvisionalOutcome: deferred(
		async () =>
			(await import("./tedi-provisional-outcomes"))
				.rollbackProvisionalOutcomeProcedure,
	),
	create: deferred(
		async () =>
			(await import("./tedi-approval-create")).createApprovalProcedure,
	),
	list: deferred(
		async () => (await import("./tedi-approval-reads")).listApprovalsProcedure,
	),
	getById: deferred(
		async () => (await import("./tedi-approval-reads")).getByIdProcedure,
	),
	getReviewManifest: deferred(
		async () =>
			(await import("./tedi-approval-reads")).getReviewManifestProcedure,
	),
	getProvenance: deferred(
		async () => (await import("./tedi-approval-reads")).getProvenanceProcedure,
	),
	resolveReviewManifest: deferred(
		async () =>
			(await import("./tedi-approval-resolve-manifest"))
				.resolveReviewManifestProcedure,
	),
	resolve: deferred(
		async () =>
			(await import("./tedi-approval-resolve")).resolveApprovalProcedure,
	),
	retryExecution: deferred(
		async () =>
			(await import("./tedi-approval-execution")).retryExecutionProcedure,
	),
	dismissExecution: deferred(
		async () =>
			(await import("./tedi-approval-execution")).dismissExecutionProcedure,
	),
	cancel: deferred(
		async () => (await import("./tedi-approval-cancel")).cancelProcedure,
	),
	clearExpired: deferred(
		async () => (await import("./tedi-approval-cancel")).clearExpiredProcedure,
	),
});
