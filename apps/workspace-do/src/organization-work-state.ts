import type {
	OrganizationAgentSessionIdentity,
	OrganizationAgentSessionState,
} from "@tedix/db/queries/durable-sqlite/organization-work-state-rpc";

export const WORK_STATE_SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_sessions (
	principal_id TEXT NOT NULL,
	session_id TEXT NOT NULL,
	state TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (principal_id, session_id)
);
`;

export function readSessionState(
	sql: SqlStorage,
	input: OrganizationAgentSessionIdentity,
) {
	return (
		sql
			.exec<{ state: OrganizationAgentSessionState }>(
				"SELECT state FROM agent_sessions WHERE principal_id = ? AND session_id = ?",
				input.principalId,
				input.sessionId,
			)
			.toArray()[0]?.state ?? null
	);
}

/** Ended and revoked are final: a later report never reopens a session. */
export function recordSession(
	sql: SqlStorage,
	input: OrganizationAgentSessionIdentity & {
		state: "active" | "ended";
		now: string;
	},
) {
	sql.exec(
		`INSERT INTO agent_sessions VALUES (?, ?, ?, ?)
		ON CONFLICT (principal_id, session_id) DO UPDATE SET
			state = excluded.state, updated_at = excluded.updated_at
		WHERE agent_sessions.state = 'active'`,
		input.principalId,
		input.sessionId,
		input.state,
		input.now,
	);
	return readSessionState(sql, input)!;
}

export function revokeSession(
	sql: SqlStorage,
	input: OrganizationAgentSessionIdentity & { now: string },
) {
	sql.exec(
		`INSERT INTO agent_sessions VALUES (?, ?, 'revoked', ?)
		ON CONFLICT (principal_id, session_id) DO UPDATE SET
			state = 'revoked', updated_at = excluded.updated_at`,
		input.principalId,
		input.sessionId,
		input.now,
	);
}
