/**
 * Approvals as MCP Tasks `input_required` (2026-07-28 Tasks extension).
 *
 * A task that waits on a durable approval reports `status: "input_required"`
 * with one `inputRequests` entry per pending approval. Each entry is an
 * `elicitation/create` form request, so any MCP host that renders elicitation
 * forms can ask the person in chat and answer with `tasks/update`:
 *
 *   inputResponses: { "approval:<id>": { action: "accept",
 *     content: { decision: "approve", note: "Looks right" } } }
 *
 * The key names the approval itself, so it is unique for the lifetime of the
 * task (clients only prompt for ids they have not seen) and an answer can be
 * checked against the approval that is pending now. The answer still goes
 * through the same durable approval endpoint and its authority checks; this
 * module only shapes the request and reads the answer.
 */
import { isRecord } from "@tedix/api-contract/utils/is-record";

const APPROVAL_INPUT_KEY_PREFIX = "approval:";

export type TaskApprovalDecision = "approve" | "reject";

export interface TaskApprovalAnswer {
	decision: TaskApprovalDecision;
	note?: string;
}

/** `inputRequests` / `inputResponses` key for one pending approval. */
export function taskApprovalInputKey(approvalId: string): string {
	return `${APPROVAL_INPUT_KEY_PREFIX}${approvalId}`;
}

/** Approval id named by an input key, or null for a non-approval key. */
export function parseTaskApprovalInputKey(key: string): string | null {
	if (!key.startsWith(APPROVAL_INPUT_KEY_PREFIX)) return null;
	const id = key.slice(APPROVAL_INPUT_KEY_PREFIX.length);
	return id ? id : null;
}

/** The `elicitation/create` form a host shows for one approval. */
export function buildTaskApprovalInputRequest(message: string): {
	method: "elicitation/create";
	params: Record<string, unknown>;
} {
	return {
		method: "elicitation/create",
		params: {
			mode: "form",
			message,
			requestedSchema: {
				type: "object",
				properties: {
					decision: {
						type: "string",
						title: "Decision",
						enum: ["approve", "reject"],
					},
					note: {
						type: "string",
						title: "Note",
						description: "Optional note recorded with the decision.",
						maxLength: 2000,
					},
				},
				required: ["decision"],
			},
		},
	};
}

/**
 * Read one approval answer. Accepts the elicitation result shape
 * (`{ action, content }`) and, for agent hosts that send the form content
 * directly, `{ decision, note }`. `decline` rejects; `cancel` or an unreadable
 * answer returns null so the approval stays pending.
 */
export function readTaskApprovalAnswer(
	response: unknown,
): TaskApprovalAnswer | null {
	if (!isRecord(response)) return null;
	if (response.action === "decline") {
		return { decision: "reject", ...readNote(response.content) };
	}
	if (response.action === "cancel") return null;
	const content =
		response.action === "accept" ? response.content : (response as unknown);
	if (!isRecord(content)) return null;
	const decision = content.decision;
	if (decision !== "approve" && decision !== "reject") return null;
	return { decision, ...readNote(content) };
}

function readNote(content: unknown): { note?: string } {
	if (!isRecord(content) || typeof content.note !== "string") return {};
	const note = content.note.trim().slice(0, 2000);
	return note ? { note } : {};
}

/**
 * The single approval answer in a `tasks/update`, matched against the
 * approval ids pending now. Throws a caller-facing message when the update
 * names an approval that is no longer pending, so a stale chat answer never
 * decides a newer approval.
 */
export function selectTaskApprovalAnswer(
	inputResponses: Record<string, unknown>,
	pendingApprovalIds: readonly string[],
):
	| { ok: true; approvalId: string; answer: TaskApprovalAnswer }
	| { ok: false; reason: "no_answer" | "not_pending" | "unreadable" } {
	const answered = Object.entries(inputResponses)
		.map(([key, value]) => ({ id: parseTaskApprovalInputKey(key), value }))
		.filter((entry): entry is { id: string; value: unknown } =>
			Boolean(entry.id),
		);
	if (answered.length === 0) return { ok: false, reason: "no_answer" };
	const current = answered.find((entry) =>
		pendingApprovalIds.includes(entry.id),
	);
	if (!current) return { ok: false, reason: "not_pending" };
	const answer = readTaskApprovalAnswer(current.value);
	if (!answer) return { ok: false, reason: "unreadable" };
	return { ok: true, approvalId: current.id, answer };
}
