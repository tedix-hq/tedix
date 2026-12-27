/**
 * Approval Workflow
 *
 * Cloudflare Workflow that manages the lifecycle of a tedi approval request:
 * 1. Wait for a resolution event, with D1 polling as the durable fallback
 * 2. Settle any linked Gadget execution exactly once
 * 3. Notify the tedi of the outcome
 * 4. On expiry: mark as expired, settle the Gadget, and notify tedi
 *
 * Triggered by: tediApprovals.create oRPC procedure
 */

import { safeExceptionTopology } from "../lib/safe-log-metadata";
import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";

import { coreDb } from "@tedix/db/core-store/scope";
import { withCoreStoreSteps } from "./core-store-step";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { expireStaleApprovals } from "@tedix/db/queries/approvals/expire";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import {
	browserTakeoverWakeRequest,
	closeWorkspaceTakeover,
	isWorkspaceTakeover,
} from "../services/browser-takeover";
import { assertWorkApprovalWakeAccepted } from "../jobs/work-approval-redrive";
import { buildTediContextWakeRequest } from "../jobs/tedi-context-wake";
import {
	failOsGadgetApprovalDispatch,
	settleOsGadgetApproval,
} from "../services/os-gadget-approval-settlement";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";

interface ApprovalWorkflowParams {
	approvalRequestId: string;
	tediId: string;
	orgId: string;
	ttlHours: number;
}

export class ApprovalWorkflow extends WorkflowEntrypoint<
	CloudflareEnv,
	ApprovalWorkflowParams
> {
	async run(event: WorkflowEvent<ApprovalWorkflowParams>, step: WorkflowStep) {
		step = withCoreStoreSteps(this.env, step);
		const { approvalRequestId, tediId, orgId, ttlHours } = event.payload;
		const db = coreDb(this.env);

		// Step 1: Expire any stale approvals across the table (housekeeping — idempotent SQL UPDATE)
		await step.do(
			"expire-stale",
			{ retries: { limit: 2, delay: "2 seconds" }, timeout: "30 seconds" },
			async () => {
				return expireStaleApprovals(db);
			},
		);

		// Step 2: wait for immediate resolver signals. The D1 read before every
		// wait closes the create/signal race; the timeout supplies a polling
		// fallback when event delivery itself fails.
		const maxAttempts = Math.ceil((ttlHours * 60) / 5);
		let finalStatus: string | null = null;

		for (let attempt = 0; attempt < maxAttempts; attempt++) {
			const status = await step.do(
				`check-status-${attempt}`,
				{ retries: { limit: 3, delay: "2 seconds" }, timeout: "15 seconds" },
				async () => {
					const request = await getApprovalRequestById(db, approvalRequestId);
					if (!request) return "not_found";
					return request.status;
				},
			);

			if (
				status === "approved" ||
				status === "rejected" ||
				status === "cancelled" ||
				status === "expired" ||
				status === "not_found"
			) {
				finalStatus = status;
				break;
			}

			try {
				await step.waitForEvent(`approval-resolution-${attempt}`, {
					type: "approval-resolution",
					timeout: "5 minutes",
				});
			} catch {
				// Timeout is expected when the resolver could not signal. The next
				// loop reads canonical D1 state and continues durably.
			}
		}

		if (!finalStatus || finalStatus === "pending") {
			finalStatus = await step.do(
				"final-status-or-expire",
				{ retries: { limit: 2, delay: "2 seconds" }, timeout: "30 seconds" },
				async () => {
					await expireStaleApprovals(db);
					const request = await getApprovalRequestById(db, approvalRequestId);
					return request?.status ?? "not_found";
				},
			);
		}

		// Step 3: settle a linked Gadget receipt. The service is a no-op for every
		// other approval type. Its deterministic run and reservation keys make the
		// Workflow's retries safe after any process interruption.
		try {
			await step.do(
				"settle-gadget-approval",
				{ retries: { limit: 4, delay: "5 seconds" }, timeout: "2 minutes" },
				async () => {
					const request = await getApprovalRequestById(db, approvalRequestId);
					if (!request) return { handled: false, reason: "request_not_found" };
					return settleOsGadgetApproval(
						{ db, env: this.env, authType: "service-binding" },
						request,
					);
				},
			);
		} catch (error) {
			console.error("Gadget approval dispatch exhausted retries", {
				exception: safeExceptionTopology(error),
			});
			await step.do(
				"fail-gadget-dispatch",
				{ retries: { limit: 3, delay: "2 seconds" }, timeout: "30 seconds" },
				async () => {
					const request = await getApprovalRequestById(db, approvalRequestId);
					if (!request) return null;
					return failOsGadgetApprovalDispatch(
						{ db, env: this.env, authType: "service-binding" },
						request,
						error,
					);
				},
			);
		}

		if (finalStatus === "approved") {
			await step.do(
				"dispatch-approved-home-machine-write",
				{ retries: { limit: 3, delay: "5 seconds" }, timeout: "30 seconds" },
				async () => {
					const request = await getApprovalRequestById(db, approvalRequestId);
					if (request?.actionType !== HOME_MACHINE_WRITE_ACTION) return;
					const { dispatchApprovedHomeMachineWrite } =
						await import("../services/home-machine-write");
					await dispatchApprovedHomeMachineWrite(
						{ db, env: this.env },
						request,
					);
				},
			);
		}

		// Step 4: Notify the tedi of the outcome (best-effort, short timeout)
		await step.do(
			"notify-tedi",
			{ retries: { limit: 2, delay: "5 seconds" }, timeout: "30 seconds" },
			async () => {
				const request = await getApprovalRequestById(db, approvalRequestId);
				if (!request) return { notified: false, reason: "request_not_found" };
				if (request.actionType === HOME_MACHINE_WRITE_ACTION) {
					// The run that asked is over, so no turn is left to tell.
					const { homeMachineWriteRunEnded } =
						await import("../services/home-machine-write");
					if (await homeMachineWriteRunEnded({ db }, request))
						return { notified: false, reason: "run_ended" };
				}

				// Look up the tedi to get its slug for routing
				const tedi = await getTediById(db, tediId);
				if (!tedi || !tedi.slug)
					return { notified: false, reason: "tedi_not_found" };
				if (request.actionType === "browser.live_view_takeover") {
					if (isWorkspaceTakeover(request)) {
						await closeWorkspaceTakeover(this.env, request, tedi);
						return { notified: false, reason: "workspace_browser_closed" };
					}
					const wake = browserTakeoverWakeRequest(
						request,
						{ slug: tedi.slug, organizationId: tedi.organizationId },
						platformDomain(this.env),
					);
					if (!wake)
						return { notified: false, reason: "takeover_not_approved" };
					if (!this.env.TEDI_SERVICE)
						throw new Error("Tedi runtime is unavailable");
					const receipt = await assertWorkApprovalWakeAccepted(
						await this.env.TEDI_SERVICE.fetch(wake),
					);
					return { notified: true, runId: receipt.runId };
				}

				// Build notification message
				const statusLabel =
					finalStatus === "approved" ||
					finalStatus === "rejected" ||
					finalStatus === "cancelled"
						? finalStatus.toUpperCase()
						: "EXPIRED";
				const message = `Approval request ${statusLabel}: "${request.description}" (action: ${request.actionType})${request.resolution ? `. Note: ${request.resolution}` : ""}`;

				if (!this.env.TEDI_SERVICE)
					return { notified: false, reason: "tedi_service_unavailable" };

				try {
					const response = await this.env.TEDI_SERVICE.fetch(
						buildTediContextWakeRequest(tedi.slug, this.env, {
							text: message,
							session_key: "main",
							client_request_id: `approval-notification:${approvalRequestId}`,
							metadata: { source: "approval_workflow", approvalRequestId },
						}),
					);
					if (!response.ok) {
						console.warn("Tedi approval notification returned an HTTP error", {
							status: response.status,
						});
						return { notified: false, status: response.status };
					}
				} catch (error) {
					console.error("Failed to notify tedi", {
						exception: safeExceptionTopology(error),
					});
					return { notified: false, reason: "notify_failed" };
				}

				return { notified: true, status: finalStatus };
			},
		);

		// Step 5: Emit audit event for workflow completion
		// Auditing is append-only; on retry we may emit duplicate audit rows — accepted
		// trade-off for ensuring the event is recorded.
		await step.do(
			"audit-completion",
			{ retries: { limit: 2, delay: "2 seconds" }, timeout: "15 seconds" },
			async () => {
				await insertAuditEvent(db, {
					organizationId: orgId,
					actorId: "approval-workflow",
					actorType: "service",
					action: `approval.workflow.${finalStatus}`,
					resourceType: "approval_request",
					resourceId: approvalRequestId,
					metadata: { tediId, finalStatus, ttlHours },
				});
			},
		);

		return {
			approvalRequestId,
			finalStatus,
		};
	}
}
