import type { CodemodeExecuteWritePayload } from "@tedix/api-contract/schemas/codemode-execute-write";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import type { HomePlanAssignmentApprovalResult } from "@tedix/api-contract/schemas/kernel-runtime";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import { resolveApprovalRequest } from "@tedix/db/queries/approvals/resolve";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { updateKernelRuntimeRunForOrg } from "@tedix/db/queries/kernel-run-updates";
import { type KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { getOrganizationTedi } from "@tedix/db/queries/kernel-runtime-support";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";
import { toJsonRecord } from "@tedix/db/utils/json";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { normalizeHomeRunRecord } from "../kernel/run-store-normalization";
import { nonNullRecord, nowIso } from "../kernel/runtime-shared";
import {
	approvalAuditActorType,
	resolveApprovalPrincipal,
} from "../tedi-approval-decision";
import { getProvisioningConfig } from "../tedis/helpers";
import { assertKernelApprovalStillPending } from "./run-reads-streams";
import { optionalString } from "@tedix/worker-kit/text";

export async function resolveDurableCodemodeAtRuntime(
	context: BaseContext,
	input: {
		decision: "approve" | "reject";
		organizationId: string;
		payload: CodemodeExecuteWritePayload;
	},
): Promise<Record<string, unknown>> {
	const tedi = await getOrganizationTedi(context.db, {
		id: input.payload.tediId,
		organizationId: input.organizationId,
	});
	if (!tedi?.slug) {
		throw createError(ErrorCodes.NOT_FOUND, "Delegated tedi not found");
	}
	const config = getProvisioningConfig(tedi, context.env);
	const masterKey = context.env.SECRETS_MASTER_KEY;
	if (!config || !masterKey) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"Tedi runtime approval transport is unavailable",
		);
	}
	const headers = new Headers({
		"Content-Type": "application/json",
		"X-Tedix-Admin-Token": masterKey,
	});
	if (config.fetcher || config.isDev) headers.set("X-Service-Binding", "true");
	if (config.hostOverride) headers.set("X-Tedix-Host", config.hostOverride);
	const response = await (config.fetcher?.fetch.bind(config.fetcher) ?? fetch)(
		`${config.workerUrl.replace(/\/+$/, "")}/__admin/durable-code/resolve`,
		{
			method: "POST",
			headers,
			body: JSON.stringify({
				decision: input.decision,
				executionId: input.payload.executionId,
				seq: input.payload.pendingSeq,
			}),
		},
	);
	const result = (await response.json().catch(() => ({}))) as Record<
		string,
		unknown
	>;
	if (!response.ok || result.ok !== true) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			`Durable Code Mode ${input.decision} failed`,
			{
				cause: result,
			},
		);
	}
	return result;
}

export async function respondDurableCodemodeApprovalCore(
	context: BaseContext,
	input: {
		approval: TediApprovalRequest;
		decision: "approve" | "reject";
		note?: string;
		organizationId: string;
		payload: CodemodeExecuteWritePayload;
		run: KernelRuntimeRun;
	},
): Promise<{
	run: HomeRun;
	assignments: HomePlanAssignmentApprovalResult[];
}> {
	if (
		input.payload.executionMode !== "durable_call" ||
		input.payload.homeRunId !== input.run.id ||
		input.payload.childRunId !== input.run.childRunId ||
		input.approval.orgId !== input.organizationId
	) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Approval is not the pending durable execution for this Home run",
		);
	}
	if (input.approval.status !== "pending") {
		throw createError(
			ErrorCodes.CONFLICT,
			`Durable execution approval is already "${input.approval.status}"`,
		);
	}
	assertKernelApprovalStillPending(input.approval);
	const resolvedBy = resolveApprovalPrincipal(context, input.approval);

	// The runtime owns exactly-once replay. Resolve there first; concurrent calls
	// are safe because CodemodeRuntime.approve/reject are explicit-id no-ops once
	// the execution has moved on. Only then close the canonical approval latch.
	const runtimeResult = await resolveDurableCodemodeAtRuntime(context, input);
	const status = input.decision === "approve" ? "approved" : "rejected";
	const resolved = await resolveApprovalRequest(context.db, input.approval.id, {
		status,
		resolvedBy,
		resolution: input.note,
	});
	if (!resolved) {
		throw createError(
			ErrorCodes.CONFLICT,
			"Failed to resolve request. It may have already been resolved.",
		);
	}
	await insertAuditEvent(context.db, {
		organizationId: input.organizationId,
		actorId: resolvedBy,
		actorType: approvalAuditActorType(context.authType),
		action: `approval.${status}`,
		resourceType: "approval_request",
		resourceId: resolved.id,
		metadata: toJsonRecord({
			source: "kernelRuntime.respondApproval",
			homeRunId: input.run.id,
			childRunId: input.payload.childRunId,
			executionId: input.payload.executionId,
			runtimeResult,
		}),
	});
	const runtimeOutput = nonNullRecord(runtimeResult.result);
	const runtimeStatus = optionalString(runtimeOutput?.status);
	if (runtimeStatus === "completed" || input.decision === "reject") {
		const resolvedAt = nowIso();
		const latest = await getKernelRuntimeRun(context.db, {
			id: input.run.id,
			organizationId: input.organizationId,
		});
		const metadata = nonNullRecord(latest?.metadata) ?? {};
		const durableResultPreview =
			input.decision === "reject"
				? `Rejected ${input.payload.connector}.${input.payload.method} in durable execution ${input.payload.executionId}.`
				: `Completed ${input.payload.connector}.${input.payload.method} in durable execution ${input.payload.executionId}.`;
		await updateKernelRuntimeRunForOrg(context.db, {
			id: input.run.id,
			organizationId: input.organizationId,
			patch: {
				status: input.decision === "reject" ? "canceled" : "completed",
				progressValue: 100,
				progressLabel: input.decision === "reject" ? "Rejected" : "Complete",
				progressDetail:
					input.decision === "reject"
						? "Durable execution rejected by operator"
						: "Durable execution approved and completed",
				latestEventKind:
					input.decision === "reject" ? "run.canceled" : "run.completed",
				latestEventAt: resolvedAt,
				completedAt: resolvedAt,
				preview: durableResultPreview,
				updatedAt: resolvedAt,
				metadata: toJsonRecord({
					...metadata,
					durableCodeResult: {
						executionId: input.payload.executionId,
						connector: input.payload.connector,
						method: input.payload.method,
						seq: input.payload.pendingSeq,
						status: input.decision === "reject" ? "rejected" : runtimeStatus,
						resolvedAt,
					},
					durableCodeApproval: {
						...nonNullRecord(metadata.durableCodeApproval),
						status,
						resolvedAt,
						resolvedBy,
					},
				}),
			},
		});
	}
	const updatedRun = await getKernelRuntimeRun(context.db, {
		id: input.run.id,
		organizationId: input.organizationId,
	});
	return {
		run: normalizeHomeRunRecord(updatedRun ?? input.run),
		assignments: [],
	};
}
