import { buildBodyExecutionResult } from "@tedix/api-contract/utils/body-execution-result";
import { buildTraceBundle } from "@tedix/api-contract/utils/trace-bundle";
import {
	runEventIds,
	traceBundleId,
} from "@tedix/context-core/harness-version";
import { bodyExecutionUsageFromSteps } from "./step-telemetry";
import type {
	TraceRecoveryEvidence,
	TraceToolStep,
} from "./trace-bundle-writer";

interface RunTraceFields {
	tediId: string;
	orgId: string | undefined;
	conversationId: string;
	sessionKey?: string;
	runId: string;
	harnessVersionId: string;
	startedAt: string;
	createdAt: string;
	bundleUri?: string;
}

export function formatSuccessTraceBundle(
	input: RunTraceFields & {
		endedAt: string;
		emitConversationCreated: boolean;
		rationaleRecordIds: string[];
		artifactIds: string[];
		evalResultId?: string;
		assistantText?: string;
		toolSteps: TraceToolStep[];
	},
) {
	const bundleId = traceBundleId(input.runId);
	const artifactIds = [...input.artifactIds];
	const bodyExecutionResult = buildBodyExecutionResult({
		id: `${bundleId}:body-execution-result`,
		bodyKind: "agent",
		status: "completed",
		runId: input.runId,
		tediId: input.tediId,
		orgId: input.orgId ?? null,
		conversationId: input.conversationId,
		sessionKey: input.sessionKey ?? null,
		harnessVersionId: input.harnessVersionId,
		traceBundleId: bundleId,
		startedAt: input.startedAt,
		endedAt: input.endedAt,
		summary: input.assistantText ? input.assistantText.slice(0, 500) : null,
		structuredResult: { outcome: "success" },
		error: null,
		// Unreported token counts and inconsistent model identity stay null.
		usage: bodyExecutionUsageFromSteps(input.toolSteps),
		session: {
			beforeRef: null,
			afterRef: null,
			adapterSessionRef: input.sessionKey ?? null,
			clearSession: false,
		},
		artifactIds,
		runtimeServices: ["cloudflare-agents", "pi", "mcp"],
	});

	return buildTraceBundle({
		id: bundleId,
		tediId: input.tediId,
		orgId: input.orgId,
		conversationId: input.conversationId,
		runId: input.runId,
		harnessVersionId: input.harnessVersionId,
		eventIds: runEventIds(input.runId, {
			emitConversationCreated: input.emitConversationCreated,
		}),
		rationaleRecordIds: input.rationaleRecordIds,
		artifactIds,
		// The merge keeps the score and redacted evidence when an ids-only write has neither.
		evalResultId: input.evalResultId ?? null,
		bundleUri: input.bundleUri,
		outcome: "success",
		bodyExecutionResult,
		createdAt: input.createdAt,
	});
}

export function formatFailureTraceBundle(
	input: RunTraceFields & {
		sessionKey: string;
		reason: string;
		partialTextLength: number;
		recovery?: TraceRecoveryEvidence;
	},
) {
	const bundleId = traceBundleId(input.runId);
	const summary = `native Pi turn failed: ${input.reason}`;
	const bodyExecutionResult = buildBodyExecutionResult({
		id: `${bundleId}:body-execution-result`,
		bodyKind: "agent",
		status: "failed",
		runId: input.runId,
		tediId: input.tediId,
		orgId: input.orgId ?? null,
		conversationId: input.conversationId,
		sessionKey: input.sessionKey,
		harnessVersionId: input.harnessVersionId,
		traceBundleId: bundleId,
		startedAt: input.startedAt,
		endedAt: input.createdAt,
		summary,
		structuredResult: {
			outcome: "failure",
			recoveryKind: input.recovery?.recoveryKind,
			attempts: input.recovery?.attempts,
			maxAttempts: input.recovery?.maxAttempts,
			partialTextLength: input.partialTextLength,
		},
		error: {
			kind: "runtime",
			message: summary,
			retryable: false,
		},
		session: {
			beforeRef: null,
			afterRef: null,
			adapterSessionRef: input.sessionKey,
			clearSession: false,
		},
		runtimeServices: ["cloudflare-agents", "pi", "mcp"],
	});

	return buildTraceBundle({
		id: bundleId,
		tediId: input.tediId,
		orgId: input.orgId,
		conversationId: input.conversationId,
		runId: input.runId,
		harnessVersionId: input.harnessVersionId,
		// No assistant fallback: message.received + run.started + run.failed.
		eventIds: runEventIds(input.runId, { terminalSequence: 2 }),
		rationaleRecordIds: [],
		artifactIds: [],
		bundleUri: input.bundleUri,
		outcome: "failure",
		summary,
		bodyExecutionResult,
		createdAt: input.createdAt,
	});
}
