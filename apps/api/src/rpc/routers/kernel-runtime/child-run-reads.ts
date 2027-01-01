import { findAskedConversation } from "../../../services/asked-chat";
import { AUTHZ, withToolFiguresWithheld } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { attachDelegationRecovery } from "./child-tree-recovery";
import {
	type ChildRunEvidenceRows,
	readChildRunEvidenceRows,
} from "../kernel/child-run-evidence-rows";
import {
	augmentTreeWithFanoutChildren,
	buildHomeChildRunTree,
} from "../kernel/child-run-tree";
import { summarizeChildRuntimeEvents } from "../kernel/child-run-events";
import type { HomeChildRunEvidence } from "@tedix/api-contract/schemas/kernel-child-runs";
import { listHomeRunFinishedEvents } from "@tedix/db/queries/kernel-runtime-events/home-run-finished";
import { type KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import {
	findKernelRuntimeRunByChild,
	getKernelRuntimeRun,
	listKernelRuntimeRuns,
} from "@tedix/db/queries/kernel-run-reads";
import { assembleHomeRunTrace } from "../kernel/home-run-trace";
import {
	childRunStatusFromSummary,
	errorMessage,
	nonNullRecord,
	resolveOrganizationId,
	shouldFailSoftChildEvidenceRead,
	shouldFailSoftHomeRunSetRead,
} from "../kernel/runtime-shared";
import { ensureHomeConversationAccess } from "../kernel/kernel-event-rows";
import { reconcileHomeRunRowsFromChildStatus } from "../kernel/run-store-reconciliation";
import { normalizeHomeRunRecord } from "../kernel/run-store-normalization";
import { getOrganizationTedi } from "@tedix/db/queries/kernel-runtime-support";
import { readChildRunStatusesForRunRows } from "../kernel/home-plan";
import { authed } from "./procedures";
import {
	childRunControlForStatus,
	normalizeChildArtifact,
	normalizeChildRuntimeEvent,
} from "./policy-normalization";
import { resolveKernelWorkstationAttachWorkOrder } from "./workstation-attach";
import { optionalString } from "@tedix/worker-kit/text";

const HOME_RUN_NOT_FOUND =
	"Home run not found in this organization. Call home.read_home_run_set with the conversationId and use an id from runSet.runs.";

export const readChildRunEvidenceRoute = authed.readChildRunEvidence
	.use(AUTHZ.tedisRead)
	.use(withToolFiguresWithheld)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		const owner = await getOrganizationTedi(context.db, {
			id: input.delegatedTediId,
			organizationId,
		});
		if (!owner) {
			throw createError(ErrorCodes.NOT_FOUND, "Delegated tedi not found");
		}
		const eventLimit = input.limit ?? 100;
		const artifactLimit = input.artifactLimit ?? 25;
		// The parent binds the child evidence to its conversation access rules.
		// Its id also keys egress events recorded under the kernel delegation.
		const dispatched = await findKernelRuntimeRunByChild(context.db, {
			organizationId,
			delegatedTediId: input.delegatedTediId,
			childRunId: input.childRunId,
		});
		if (!dispatched) {
			throw createError(ErrorCodes.NOT_FOUND, HOME_RUN_NOT_FOUND);
		}
		await ensureHomeConversationAccess(context, {
			conversationId: dispatched.conversationId,
			organizationId,
			required: "read",
		});
		let evidenceRows: ChildRunEvidenceRows & { eventReadAvailable: boolean };
		try {
			evidenceRows = await readChildRunEvidenceRows(context, {
				artifactLimit,
				eventLimit,
				includeMappedWorkstationRun: true,
				kernelRunId: dispatched?.id,
				organizationId,
				runId: input.childRunId,
				tediId: input.delegatedTediId,
			});
		} catch (error) {
			if (shouldFailSoftChildEvidenceRead(error)) {
				console.warn("[kernelRuntime] child run evidence read failed", {
					organizationId,
					runId: input.childRunId,
					tediId: input.delegatedTediId,
					error: errorMessage(error),
				});
				evidenceRows = {
					artifactRows: [],
					eventRows: [],
					observedRunIds: [input.childRunId],
					eventReadAvailable: false,
				};
			} else {
				throw error;
			}
		}
		const storeHealthy = evidenceRows.eventReadAvailable;
		const { artifactRows, eventRows, observedRunIds } = evidenceRows;
		const artifacts = artifactRows.map(normalizeChildArtifact);
		const summary = summarizeChildRuntimeEvents(eventRows);
		const status = childRunStatusFromSummary(summary);
		const terminalEventKind =
			(summary?.childRunTerminalEventKind as
				| HomeChildRunEvidence["terminalEventKind"]
				| undefined) ?? null;
		const knownDispatched = Boolean(dispatched);
		const populated: boolean | undefined =
			eventRows.length > 0
				? true
				: storeHealthy && knownDispatched
					? false
					: undefined;
		const workItemId =
			optionalString(nonNullRecord(dispatched?.metadata)?.workItemId) ??
			optionalString(nonNullRecord(dispatched?.runtimeMetadata)?.workItemId) ??
			null;
		return {
			evidence: {
				organizationId,
				delegatedTediId: input.delegatedTediId,
				childRunId: input.childRunId,
				workItemId,
				observedRunIds,
				status,
				latestEventAt:
					(summary?.childRunLatestEventAt as string | null | undefined) ?? null,
				latestEventKind:
					(summary?.childRunLatestEventKind as
						| HomeChildRunEvidence["latestEventKind"]
						| undefined) ?? null,
				terminalAt:
					(summary?.childRunTerminalAt as string | null | undefined) ?? null,
				terminalEventKind,
				stopReason:
					(summary?.childRunStopReason as string | null | undefined) ?? null,
				preview:
					(summary?.childRunPreview as string | null | undefined) ?? null,
				events: eventRows.map(normalizeChildRuntimeEvent),
				artifacts,
				control: childRunControlForStatus(status),
				...(populated !== undefined
					? {
							populated,
						}
					: {}),
				storeHealthy,
			},
		};
	});

export const readChildRunTreeRoute = authed.readChildRunTree
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		const conversationId = await findAskedConversation(context, {
			organizationId,
			conversationId: input.conversationId,
		});
		await ensureHomeConversationAccess(context, {
			conversationId,
			organizationId,
			required: "read",
		});
		const limit = input.limit ?? 50;
		let rows: KernelRuntimeRun[];
		try {
			rows = await listKernelRuntimeRuns(context.db, {
				organizationId,
				conversationId,
				limit,
			});
		} catch (error) {
			if (shouldFailSoftHomeRunSetRead(error)) {
				console.warn("[kernelRuntime] child-run tree read failed", {
					organizationId,
					conversationId,
					error: errorMessage(error),
				});
				return {
					tree: buildHomeChildRunTree({
						organizationId,
						conversationId,
						runs: [],
					}),
				};
			}
			throw error;
		}
		const { childRunStatuses } = await readChildRunStatusesForRunRows(
			context,
			rows,
		);
		const runs = rows.map((row) =>
			normalizeHomeRunRecord(row, childRunStatuses),
		);
		const baseTree = buildHomeChildRunTree({
			organizationId,
			conversationId,
			runs,
		});
		const fanoutTree = await augmentTreeWithFanoutChildren(
			context,
			baseTree,
			rows,
		);
		const canEdit = await ensureHomeConversationAccess(context, {
			conversationId,
			organizationId,
			required: "edit",
		}).then(
			() => true,
			() => false,
		);
		const tree = await attachDelegationRecovery(context, {
			organizationId,
			tree: fanoutTree,
			canEdit,
		});
		return {
			tree,
		};
	});

export const resolveDelegationWorkOrderRoute = authed.resolveDelegationWorkOrder
	.use(AUTHZ.tedisWrite)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		return resolveKernelWorkstationAttachWorkOrder(context, {
			approvalRequestId: input.approvalRequestId,
			organizationId,
			resolution: input.resolution,
			status: input.status,
		});
	});

export const readRunRoute = authed.readRun
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		let row: KernelRuntimeRun | undefined;
		try {
			row = await getKernelRuntimeRun(context.db, {
				id: input.runId,
				organizationId,
			});
			if (!row) {
				// A completion notice may name a delegated child. Its parent owns
				// the Home result and the conversation ACL checked below.
				const [child] = await listHomeRunFinishedEvents(context.db, {
					organizationId,
					runId: input.runId,
					limit: 1,
					head: true,
				});
				if (child?.parentRunId)
					row = await getKernelRuntimeRun(context.db, {
						organizationId,
						id: child.parentRunId,
					});
			}
		} catch (error) {
			if (shouldFailSoftHomeRunSetRead(error)) {
				console.warn("[kernelRuntime] run read failed", {
					organizationId,
					homeRunId: input.runId,
					error: errorMessage(error),
				});
				throw createError(ErrorCodes.NOT_FOUND, HOME_RUN_NOT_FOUND);
			}
			throw error;
		}
		if (!row) {
			throw createError(ErrorCodes.NOT_FOUND, HOME_RUN_NOT_FOUND);
		}
		await ensureHomeConversationAccess(context, {
			conversationId: row.conversationId,
			organizationId,
			required: "read",
		});
		const { childRunStatuses, unavailableChildRunKeys } =
			await readChildRunStatusesForRunRows(context, [row]);
		const [reconciledRow = row] = await reconcileHomeRunRowsFromChildStatus(
			context,
			{
				unavailableChildRunKeys,
				childRunStatuses,
				rows: [row],
			},
		);
		const run = normalizeHomeRunRecord(reconciledRow, childRunStatuses);
		// The stored status drives Work settlement. The single-run read can
		// expose the more precise result already captured in delegation metadata.
		return {
			run:
				run.status === "failed" && run.metadata?.delegationStatus === "partial"
					? { ...run, status: "partial" as const }
					: run,
		};
	});

export const readRunTraceRoute = authed.readRunTrace
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		const row = await getKernelRuntimeRun(context.db, {
			id: input.runId,
			organizationId,
		});
		if (!row) {
			throw createError(ErrorCodes.NOT_FOUND, HOME_RUN_NOT_FOUND);
		}
		await ensureHomeConversationAccess(context, {
			conversationId: row.conversationId,
			organizationId,
			required: "read",
		});
		return {
			trace: await assembleHomeRunTrace(context, row),
		};
	});
