import type {
	HarnessInspection,
	SubmissionRecord,
} from "@earendil-works/pi-durable";
import {
	TediRuntimeRecoveryDiagnosticResponseSchema,
	TediRuntimeRecoveryFailureCodeSchema,
	TediRuntimeRecoveryQuerySchema,
	type TediRuntimeRecoveryDiagnosticResponse,
	type TediRuntimeRecoveryFailureCode,
} from "@tedix/api-contract/schemas/tedi-runtime-diagnostics";

/** Only a known code crosses the admin boundary; any other message stays private. */
export function piRecoveryFailureCode(
	error: unknown,
): TediRuntimeRecoveryFailureCode {
	const parsed = TediRuntimeRecoveryFailureCodeSchema.safeParse(
		error instanceof Error ? error.message : undefined,
	);
	return parsed.success ? parsed.data : "pi_recovery_unavailable";
}

function submissionMetadata(row: SubmissionRecord) {
	return {
		id: row.id,
		conversationId: row.conversationId,
		operationId: row.requestId ?? null,
		type: row.type,
		status: row.status,
	};
}

/** Projection deliberately constructs each field; native task payloads never cross this boundary. */
export function projectPiRecovery(input: {
	sessionKey: string;
	conversationId: number;
	inspection: HarnessInspection;
	operation?: SubmissionRecord;
	now?: string;
}): TediRuntimeRecoveryDiagnosticResponse {
	const tasks = input.inspection.tasks.filter(
		(view) => view.record.conversationId === input.conversationId,
	);
	const submissions = input.inspection.submissions.filter(
		(row) => row.conversationId === input.conversationId,
	);
	const parsed = TediRuntimeRecoveryDiagnosticResponseSchema.safeParse({
		ok: true,
		runtime: "pi",
		sessionKey: input.sessionKey,
		sampledAt: input.now ?? new Date().toISOString(),
		conversationId: input.conversationId,
		scheduling: input.inspection.scheduling,
		operation: input.operation ? submissionMetadata(input.operation) : null,
		tasks: tasks.slice(0, 50).map((view) => ({
			id: view.record.id,
			conversationId: view.record.conversationId,
			kind: view.record.kind,
			owner: view.record.owner ?? null,
			background: view.record.background,
			abortRequested: view.record.abortRequested,
			status: view.record.state.status,
			view: view.state.kind,
			blockedReason: view.state.kind === "blocked" ? view.state.reason : null,
			...(view.state.kind === "sleeping" &&
			typeof view.state.until === "number" &&
			Number.isFinite(view.state.until) &&
			view.state.until >= 0 &&
			view.state.until <= 8_640_000_000_000_000
				? { sleepUntil: view.state.until }
				: {}),
			...(typeof view.record.restarts === "number" &&
			Number.isSafeInteger(view.record.restarts) &&
			view.record.restarts >= 0
				? { restarts: view.record.restarts }
				: {}),
			waitingOn:
				view.state.kind === "waiting" ? view.state.on.slice(0, 20) : [],
			waitingOnTruncated:
				view.state.kind === "waiting" && view.state.on.length > 20,
		})),
		submissions: submissions.slice(0, 50).map(submissionMetadata),
		taskCount: tasks.length,
		submissionCount: submissions.length,
		truncated: tasks.length > 50 || submissions.length > 50,
	});
	if (!parsed.success) throw new Error("pi_recovery_projection_invalid");
	return parsed.data;
}

/** Lookup is gated before get(), which would otherwise register a new child. */
export async function inspectExistingPiFacet<T>(input: {
	sessionKey: string;
	operationId?: string;
	has: (name: string) => boolean;
	get: (name: string) => Promise<{
		inspectRecovery(sessionKey: string, operationId?: string): Promise<T>;
	}>;
}): Promise<T> {
	if (
		!TediRuntimeRecoveryQuerySchema.safeParse({
			sessionKey: input.sessionKey,
			operationId: input.operationId,
		}).success
	)
		throw new Error("pi_recovery_invalid_query");
	const name = input.sessionKey.replace(/[^a-zA-Z0-9_-]/g, "_");
	if (!input.has(name)) throw new Error("pi_recovery_session_unavailable");
	return (await input.get(name)).inspectRecovery(
		input.sessionKey,
		input.operationId,
	);
}
