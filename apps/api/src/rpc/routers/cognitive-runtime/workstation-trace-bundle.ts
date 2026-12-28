import type { BaseContext } from "../../orpc";
import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import { buildBodyExecutionResult } from "@tedix/api-contract/utils/body-execution-result";
import { buildHarnessSubjectTraceBundle } from "@tedix/api-contract/utils/trace-bundle";
import {
	traceBundleId as buildTraceBundleId,
	traceReferenceEventIds,
} from "@tedix/context-core/harness-version";
import { ensureActiveKernelHarnessVersion } from "../../../services/harness-persistence";
import { recordHarnessSubjectTraceBundle } from "@tedix/db/queries/harness-version/trace-bundles";
import {
	isWorkstationEgressEventKind,
	workstationFromEgressEvent,
} from "./event-kinds";
import { nonNullRecord } from "./runtime-event-normalize";
import { optionalString } from "@tedix/worker-kit/text";

export async function recordWorkstationEgressTraceBundle(
	context: BaseContext,
	input: {
		event: TediRuntimeEvent;
		organizationId: string;
	},
): Promise<void> {
	const { event } = input;
	if (!event.runId || !isWorkstationEgressEventKind(event.kind)) return;
	const payload = nonNullRecord(event.payload) ?? {};
	const runtimeMetadata = nonNullRecord(event.runtime?.metadata) ?? {};
	const traceBundleId = buildTraceBundleId(event.runId);
	const egressTraceBundleId =
		optionalString(payload.traceBundleId) ??
		optionalString(runtimeMetadata.traceBundleId) ??
		null;
	const traceId =
		optionalString(payload.traceId) ??
		optionalString(runtimeMetadata.traceId) ??
		null;
	const decision =
		optionalString(payload.decision) ??
		(event.kind === "workstation.egress.allow" ? "allow" : "deny");
	const host = optionalString(payload.host) ?? null;
	const reason = optionalString(payload.reason) ?? null;
	const workItemId =
		optionalString(payload.workItemId) ??
		optionalString(runtimeMetadata.workItemId) ??
		null;
	const summary = `Workstation egress ${decision}${host ? ` for ${host}` : ""}`;
	const { version } = await ensureActiveKernelHarnessVersion(context.db, {
		orgId: input.organizationId,
		components: {
			workstation_egress: "runtime-event-v1",
		},
		reason: "workstation egress event observed",
		metadata: {
			surface: "workstation.egress",
			source: "cognitiveRuntime.recordEvent",
		},
		createdAt: event.createdAt,
	});
	const bodyExecutionResult = buildBodyExecutionResult({
		bodyKind: "workstation-egress",
		status: "completed",
		runId: event.runId,
		tediId: event.tediId,
		orgId: input.organizationId,
		conversationId: event.conversationId,
		harnessVersionId: version.id,
		traceBundleId,
		workstation: workstationFromEgressEvent(event),
		startedAt: event.createdAt,
		endedAt: event.createdAt,
		summary,
		structuredResult: {
			eventId: event.id,
			kind: event.kind,
			decision,
			host,
			reason,
			traceId,
			egressTraceBundleId,
			workItemId,
		},
		runtimeServices: ["cognitive-runtime", "workstation-egress"],
	});
	await recordHarnessSubjectTraceBundle(
		context.db,
		buildHarnessSubjectTraceBundle({
			id: traceBundleId,
			subjectKind: version.subjectKind,
			subjectId: version.subjectId,
			tediId: null,
			orgId: input.organizationId,
			conversationId: event.conversationId,
			runId: event.runId,
			harnessVersionId: version.id,
			createdAt: event.createdAt,
			eventIds: traceReferenceEventIds(event.id),
			rationaleRecordIds: [],
			artifactIds: [],
			bundleUri: null,
			summary,
			outcome: "success",
			bodyExecutionResult,
			metadata: {
				source: "cognitiveRuntime.recordEvent",
				surface: "workstation.egress",
				delegatedTediId: event.tediId,
				egressEventIds: [event.id],
				egressTraceBundleId,
				traceId,
				decision,
				host,
				reason,
				workItemId,
			},
		}),
	);
}
