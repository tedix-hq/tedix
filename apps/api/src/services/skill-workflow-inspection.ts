import {
	SkillWorkflowConnectionRecoverySchema,
	SkillWorkflowToolApprovalSchema,
	SkillWorkflowStepAuthorMetadataSchema,
	type SkillWorkflowStep,
	type SkillWorkflowToolCall,
} from "@tedix/api-contract/schemas/skill-move-schemas";
import type { ResolvedSkillRunArtifact } from "./skill-workflow-artifacts";

function decodedStepName(value: string): string | null {
	if (!value.startsWith("x:")) return null;
	try {
		return decodeURIComponent(value.slice(2));
	} catch {
		return null;
	}
}

function parsePathCounter(value: string, minimum: number): number | null {
	if (!/^\d+$/.test(value)) return null;
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) && parsed >= minimum ? parsed : null;
}

function parseJson(content: string | null): unknown {
	if (content == null) return null;
	try {
		return JSON.parse(content);
	} catch {
		return content;
	}
}

function recordValue(
	value: unknown,
	keys: string[],
): string | null | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	for (const key of keys) {
		const found = record[key];
		if (typeof found === "string") return found;
	}
	for (const nestedKey of [
		"step",
		"request",
		"call",
		"tool",
		"metadata",
		"context",
	]) {
		const nested = record[nestedKey];
		const found = recordValue(nested, keys);
		if (found) return found;
	}
	return null;
}

function recordUnknown(value: unknown, keys: string[]): unknown {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	for (const key of keys) {
		if (record[key] !== undefined) return record[key];
	}
	for (const nestedKey of [
		"step",
		"request",
		"call",
		"tool",
		"metadata",
		"context",
	]) {
		const found = recordUnknown(record[nestedKey], keys);
		if (found !== null && found !== undefined) return found;
	}
	return null;
}

function workflowAuthorMetadata(
	data: unknown,
	sensitiveOutput: boolean | null,
) {
	if (
		sensitiveOutput === true ||
		!data ||
		typeof data !== "object" ||
		Array.isArray(data)
	) {
		return undefined;
	}
	const parsed = SkillWorkflowStepAuthorMetadataSchema.safeParse(
		(data as Record<string, unknown>).authorMetadata,
	);
	return parsed.success ? parsed.data : undefined;
}

function workflowRecordStatus(data: unknown): SkillWorkflowStep["status"] {
	const raw = recordValue(data, ["status", "outcome"]);
	if (!raw) return null;
	switch (raw.toLowerCase()) {
		case "started":
		case "starting":
			return "started";
		case "success":
		case "succeeded":
		case "complete":
		case "completed":
			return "succeeded";
		case "failure":
		case "failed":
		case "errored":
			return "failed";
		case "waiting":
		case "paused":
			return "waiting";
		case "resolved":
		case "resumed":
		case "received":
			return "resolved";
		default:
			return null;
	}
}

function nonnegativeNumberValue(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? value
		: null;
}

function booleanValue(value: unknown): boolean | null {
	return typeof value === "boolean" ? value : null;
}

function workflowRetryable(data: unknown): boolean | null {
	const explicit = booleanValue(recordUnknown(data, ["retryable"]));
	if (explicit != null) return explicit;
	const error = recordUnknown(data, ["error"]);
	const errorName = recordValue(error, ["name"]);
	return errorName && /nonretryable/i.test(errorName) ? false : null;
}

/**
 * Turn durable step artifacts into a stable, agent-readable projection. The
 * parser is deliberately path-driven: runtime record payloads can evolve while
 * the path grammar remains the durable public contract.
 */
export function parseSkillWorkflowRecords(
	resolvedArtifacts: ResolvedSkillRunArtifact[],
	options?: { includeContent?: boolean },
): { steps: SkillWorkflowStep[]; toolCalls: SkillWorkflowToolCall[] } {
	const steps: SkillWorkflowStep[] = [];
	const toolCalls: SkillWorkflowToolCall[] = [];
	const includeContent = options?.includeContent ?? true;

	for (const { artifact, content } of resolvedArtifacts) {
		const segments = artifact.path.split("/");
		let stepIndex = 0;
		let executionEpoch = 0;
		if (segments[0] === "epochs" && segments[2] === "steps") {
			const parsedEpoch = parsePathCounter(segments[1] ?? "", 0);
			if (parsedEpoch == null) continue;
			executionEpoch = parsedEpoch;
			stepIndex = 2;
		}
		if (segments[stepIndex] !== "steps" || segments.length < stepIndex + 4) {
			continue;
		}
		const count = parsePathCounter(segments[stepIndex + 2] ?? "", 1);
		if (count == null) continue;

		const name = decodedStepName(segments[stepIndex + 1] ?? "");
		if (name == null) continue;
		const family = segments[stepIndex + 3] ?? "";
		const leaf = segments.at(-1) ?? "";
		const parsedData = parseJson(content);
		const status = workflowRecordStatus(parsedData);
		const sensitiveOutput = booleanValue(
			recordUnknown(parsedData, ["sensitiveOutput"]),
		);
		const authorMetadata = workflowAuthorMetadata(parsedData, sensitiveOutput);
		const toolApproval = SkillWorkflowToolApprovalSchema.safeParse(
			recordUnknown(parsedData, ["toolApproval"]),
		).data;
		const base = {
			path: artifact.path,
			name,
			count,
			executionEpoch,
			stepId: recordValue(parsedData, ["stepId", "id"]),
			outcome:
				status === "started" || status === "waiting"
					? ("pending" as const)
					: artifact.outcome,
			status,
			durationMs: nonnegativeNumberValue(
				recordUnknown(parsedData, ["durationMs"]),
			),
			retryable: workflowRetryable(parsedData),
			sensitiveOutput,
			outputArtifactPath: recordValue(parsedData, ["outputArtifactPath"]),
			error: recordUnknown(parsedData, ["error"]),
			...(authorMetadata ? { authorMetadata } : {}),
			...(SkillWorkflowConnectionRecoverySchema.safeParse(
				recordUnknown(parsedData, ["connectionRecovery"]),
			).success
				? {
						connectionRecovery: SkillWorkflowConnectionRecoverySchema.parse(
							recordUnknown(parsedData, ["connectionRecovery"]),
						),
					}
				: {}),
			...(toolApproval ? { toolApproval } : {}),
			provenance: "step_artifact" as const,
			mimeType: artifact.mimeType,
			sizeBytes: artifact.sizeBytes,
			createdAt: artifact.createdAt ?? null,
			data: includeContent ? parsedData : null,
		} as const;

		if (family === "attempts") {
			// Current runtime grammar nests call/rollback evidence under the
			// attempt: attempts/<attempt>/calls/<phase>/<ordinal>.json and
			// attempts/<attempt>/rollback.json. Older runners emitted the flatter
			// attempts/<attempt>.json shape, so retain both.
			const nestedAttempt = parsePathCounter(segments[stepIndex + 4] ?? "", 1);
			if (nestedAttempt != null && segments[stepIndex + 5] === "calls") {
				const ordinal = parsePathCounter(leaf.replace(/\.json$/i, ""), 1);
				if (ordinal == null) continue;
				const idempotency = recordUnknown(parsedData, ["idempotency"]);
				const toolCall: SkillWorkflowToolCall = {
					...base,
					kind: "tool_call",
					ordinal,
					attempt: nestedAttempt,
					phase: segments[stepIndex + 6] ?? recordValue(parsedData, ["phase"]),
					namespace: recordValue(parsedData, ["namespace", "app", "server"]),
					method: recordValue(parsedData, ["method", "tool", "toolName"]),
					callId: recordValue(parsedData, ["callId", "call_id"]),
					idempotencyKey: recordValue(parsedData, [
						"idempotencyKey",
						"idempotency_key",
					]),
					idempotencyRequested: booleanValue(
						recordUnknown(idempotency, ["requested"]),
					),
					providerConfirmation: recordValue(idempotency, [
						"providerConfirmation",
					]),
				};
				steps.push(toolCall);
				toolCalls.push(toolCall);
				continue;
			}
			if (
				nestedAttempt != null &&
				segments[stepIndex + 5] === "rollback.json"
			) {
				steps.push({ ...base, kind: "rollback", attempt: nestedAttempt });
				continue;
			}

			if (segments.length !== stepIndex + 5) continue;
			const attempt = parsePathCounter(leaf.replace(/\.json$/i, ""), 1);
			if (attempt != null) {
				steps.push({ ...base, kind: "attempt", attempt });
			}
			continue;
		}

		if (family === "rollbacks") {
			const attempt = parsePathCounter(leaf.replace(/\.json$/i, ""), 1);
			if (attempt != null) {
				steps.push({ ...base, kind: "rollback", attempt });
			}
			continue;
		}

		if (family === "calls") {
			const match = /^(\d+)-attempt-(\d+)\.json$/i.exec(leaf);
			if (!match) continue;
			const ordinal = parsePathCounter(match[1]!, 1);
			const attempt = parsePathCounter(match[2]!, 1);
			if (ordinal == null || attempt == null) continue;
			const idempotency = recordUnknown(parsedData, ["idempotency"]);
			const toolCall: SkillWorkflowToolCall = {
				...base,
				kind: "tool_call",
				ordinal,
				attempt,
				phase: recordValue(parsedData, ["phase"]),
				namespace: recordValue(parsedData, ["namespace", "app", "server"]),
				method: recordValue(parsedData, ["method", "tool", "toolName"]),
				callId: recordValue(parsedData, ["callId", "call_id"]),
				idempotencyKey: recordValue(parsedData, [
					"idempotencyKey",
					"idempotency_key",
				]),
				idempotencyRequested: booleanValue(
					recordUnknown(idempotency, ["requested"]),
				),
				providerConfirmation: recordValue(idempotency, [
					"providerConfirmation",
				]),
			};
			steps.push(toolCall);
			toolCalls.push(toolCall);
			continue;
		}

		const primitive = family.replace(/\.json$/i, "");
		const kind =
			primitive === "sleep"
				? "sleep"
				: primitive === "sleepUntil"
					? "sleep_until"
					: primitive === "waitForEvent"
						? "wait_for_event"
						: "other";
		steps.push({ ...base, kind, attempt: artifact.attempt });
	}

	steps.sort((a, b) => {
		const byCreated = (a.createdAt ?? "").localeCompare(b.createdAt ?? "");
		if (byCreated !== 0) return byCreated;
		return a.path.localeCompare(b.path);
	});
	toolCalls.sort((a, b) => a.path.localeCompare(b.path));
	return { steps, toolCalls };
}

/**
 * Parse a multi-run artifact set while preserving each run's structured
 * evidence boundary before concatenating the projections.
 */
export function parseSkillWorkflowRecordsByRun(
	resolvedArtifacts: ResolvedSkillRunArtifact[],
	options?: { includeContent?: boolean },
): { steps: SkillWorkflowStep[]; toolCalls: SkillWorkflowToolCall[] } {
	const byRun = new Map<string, ResolvedSkillRunArtifact[]>();
	for (const resolved of resolvedArtifacts) {
		const current = byRun.get(resolved.artifact.runId) ?? [];
		current.push(resolved);
		byRun.set(resolved.artifact.runId, current);
	}
	const parsed = [...byRun.values()].map((artifacts) =>
		parseSkillWorkflowRecords(artifacts, options),
	);
	return {
		steps: parsed.flatMap((result) => result.steps),
		toolCalls: parsed.flatMap((result) => result.toolCalls),
	};
}
