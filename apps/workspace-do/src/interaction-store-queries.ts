import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import type {
	TediApprovalProposalPayload,
	WorkApprovalReceipt,
} from "@tedix/db/queries/durable-sqlite/organization-approval-rpc";
import { ATTEMPT_LEASE_SCHEMA } from "./organization-attempt-lease";
import { MACHINE_STATE_SCHEMA } from "./organization-machine-schema";
import { WORK_RECORD_SCHEMA } from "./organization-work-record-schema";
import { WORK_STATE_SCHEMA } from "./organization-work-state";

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
${WORK_RECORD_SCHEMA}
-- Leftovers of a removed trial.
DROP INDEX IF EXISTS dispatch_shadow_due_time;
DROP INDEX IF EXISTS dispatch_shadow_reservation_pool;
DROP TABLE IF EXISTS dispatch_shadow_snapshot;
DROP TABLE IF EXISTS dispatch_shadow_work;
DROP TABLE IF EXISTS dispatch_shadow_due;
DROP TABLE IF EXISTS dispatch_shadow_pool;
DROP TABLE IF EXISTS dispatch_shadow_reservation;
`;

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
			throw new Error(
				"Tedi approval proposal is not one the organization store keeps",
			);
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
