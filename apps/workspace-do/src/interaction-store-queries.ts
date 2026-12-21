import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import type {
	TediApprovalProposalPayload,
	WorkApprovalReceipt,
} from "@tedix/db/queries/durable-sqlite/organization-approval-rpc";
import type { WorkInteraction } from "@tedix/db/schema/work-interactions";
import { ATTEMPT_LEASE_SCHEMA } from "./organization-attempt-lease";
import { MACHINE_STATE_SCHEMA } from "./organization-machine-schema";
import { WORK_RECORD_SCHEMA } from "./organization-work-record-schema";
import { WORK_STATE_SCHEMA } from "./organization-work-state";

const INDEX_PAGE_LIMIT = 50;

export const INTERACTION_STORE_SCHEMA = `
CREATE TABLE IF NOT EXISTS interactions (
	id TEXT PRIMARY KEY NOT NULL,
	version INTEGER NOT NULL,
	payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS responses (
	id TEXT PRIMARY KEY NOT NULL,
	interaction_id TEXT NOT NULL REFERENCES interactions(id),
	version INTEGER NOT NULL,
	responded_at TEXT NOT NULL,
	payload TEXT NOT NULL,
	delivery TEXT,
	UNIQUE (interaction_id, version)
);
CREATE INDEX IF NOT EXISTS responses_by_time
	ON responses (interaction_id, responded_at, id);
CREATE TABLE IF NOT EXISTS pending_mirrors (
	interaction_id TEXT PRIMARY KEY NOT NULL,
	response_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS work_approval_receipts (
	proposal_id TEXT PRIMARY KEY NOT NULL,
	decision TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tedi_approval_proposals (
	request_id TEXT PRIMARY KEY NOT NULL,
	payload TEXT NOT NULL
);
${ATTEMPT_LEASE_SCHEMA}
${WORK_STATE_SCHEMA}
${MACHINE_STATE_SCHEMA}
${WORK_RECORD_SCHEMA}`;

export function mirrorApprovalReceipt(
	sql: SqlStorage,
	receipt: WorkApprovalReceipt,
) {
	const decision = stableStringify(receipt.decision);
	sql.exec(
		"INSERT INTO work_approval_receipts VALUES (?, ?) ON CONFLICT DO NOTHING",
		receipt.proposal.id,
		decision,
	);
	const stored = sql
		.exec<{ decision: string }>(
			"SELECT decision FROM work_approval_receipts WHERE proposal_id = ?",
			receipt.proposal.id,
		)
		.one();
	if (stored.decision !== decision)
		throw new Error(
			"Organization Work approval receipt disagrees with the shared store",
		);
	return {
		...receipt,
		decision: JSON.parse(stored.decision) as WorkApprovalReceipt["decision"],
	};
}

export function saveTediApprovalPayloads(
	sql: SqlStorage,
	orgId: string,
	proposals: TediApprovalProposalPayload[],
) {
	return proposals.map(({ id, payload }) => {
		if (payload.kind !== "home_tool_write" || payload.organizationId !== orgId)
			throw new Error("Tedi approval proposal is outside the pilot scope");
		const encoded = stableStringify(payload);
		sql.exec(
			"INSERT INTO tedi_approval_proposals VALUES (?, ?) ON CONFLICT DO NOTHING",
			id,
			encoded,
		);
		const stored = sql
			.exec<{ payload: string }>(
				"SELECT payload FROM tedi_approval_proposals WHERE request_id = ?",
				id,
			)
			.one();
		if (stored.payload !== encoded)
			throw new Error("Tedi approval proposal payload changed");
		return {
			id,
			payload: JSON.parse(
				stored.payload,
			) as TediApprovalProposalPayload["payload"],
		};
	});
}

export function recordPendingMirror(
	sql: SqlStorage,
	interactionId: string,
	responseId: string,
) {
	sql.exec(
		"INSERT INTO pending_mirrors VALUES (?, ?)",
		interactionId,
		responseId,
	);
}

export function readInteractionIndex(
	sql: SqlStorage,
	afterId: string,
	limit: number,
) {
	if (!Number.isInteger(limit) || limit < 1 || limit > INDEX_PAGE_LIMIT)
		throw new Error("Invalid interaction index page size");
	const rows = sql
		.exec<
			Pick<WorkInteraction, "id" | "version" | "status" | "dueAt" | "createdAt">
		>(
			`SELECT id, version, json_extract(payload, '$.status') AS status,
				json_extract(payload, '$.dueAt') AS dueAt,
				json_extract(payload, '$.createdAt') AS createdAt
			FROM interactions WHERE id > ? ORDER BY id LIMIT ?`,
			afterId,
			limit + 1,
		)
		.toArray();
	return {
		entries: rows.slice(0, limit),
		next: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null,
	};
}
