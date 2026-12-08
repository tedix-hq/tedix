import type {
	HomeAccessError,
	HomeArtifactRef,
	HomeRequestEvent,
	HomeRequestView,
	HomeWake,
} from "@tedix/db/queries/durable-sqlite/organization-home-rpc";
import type { readHomePilotSource } from "@tedix/db/queries/kernel-home-pilot";
import type { KernelRequestRow } from "@tedix/db/schema/kernel-requests";

/**
 * The pilot organization's copy of one Home request family: the request and
 * its history, the grants, wake entries and artifact references of its
 * conversation. Home chats carry no workspace key, so nothing here names one.
 */
export const HOME_STATE_SCHEMA = `
CREATE TABLE IF NOT EXISTS home_requests (
	id TEXT PRIMARY KEY NOT NULL,
	owner_user_id TEXT NOT NULL,
	conversation_id TEXT,
	version INTEGER NOT NULL,
	payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS home_request_events (
	request_id TEXT NOT NULL,
	version INTEGER NOT NULL,
	payload TEXT NOT NULL,
	PRIMARY KEY (request_id, version)
);
CREATE TABLE IF NOT EXISTS home_grants (
	conversation_id TEXT NOT NULL,
	user_id TEXT NOT NULL,
	PRIMARY KEY (conversation_id, user_id)
);
CREATE TABLE IF NOT EXISTS home_wakes (
	id TEXT PRIMARY KEY NOT NULL,
	conversation_id TEXT NOT NULL,
	queued_at TEXT NOT NULL,
	acked_at TEXT,
	payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS home_wakes_pending
	ON home_wakes (conversation_id, acked_at, queued_at, id);
CREATE TABLE IF NOT EXISTS home_artifacts (
	id TEXT PRIMARY KEY NOT NULL,
	conversation_id TEXT NOT NULL,
	created_at TEXT NOT NULL,
	payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS home_artifacts_by_conversation
	ON home_artifacts (conversation_id, created_at, id);
`;

type Source = NonNullable<Awaited<ReturnType<typeof readHomePilotSource>>>;

export class HomeAccessRefusal extends Error {
	constructor(readonly detail: HomeAccessError) {
		super(`${detail.code}: ${detail.message}`);
	}
}

/**
 * Bring the copy level with the shared store. History is immutable and only
 * added; the request moves forward by version; a wake entry that was
 * acknowledged stays acknowledged.
 */
export function copyHomeSource(sql: SqlStorage, source: Source) {
	const { request } = source;
	sql.exec(
		`INSERT INTO home_requests VALUES (?, ?, ?, ?, ?)
		ON CONFLICT (id) DO UPDATE SET
			conversation_id = excluded.conversation_id,
			version = excluded.version,
			payload = excluded.payload
		WHERE excluded.version >= home_requests.version`,
		request.id,
		request.ownerUserId,
		request.conversationId,
		request.version,
		JSON.stringify(request),
	);
	for (const event of source.events)
		sql.exec(
			"INSERT INTO home_request_events VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
			event.requestId,
			event.version,
			JSON.stringify(event),
		);
	const conversationId = request.conversationId;
	if (!conversationId) return;
	// Grants are a set the shared store owns: the copy mirrors it exactly.
	sql.exec("DELETE FROM home_grants WHERE conversation_id = ?", conversationId);
	for (const grant of source.grants)
		sql.exec(
			"INSERT INTO home_grants VALUES (?, ?) ON CONFLICT DO NOTHING",
			conversationId,
			grant.userId,
		);
	for (const wake of source.wakes)
		sql.exec(
			`INSERT INTO home_wakes VALUES (?, ?, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET
				acked_at = COALESCE(home_wakes.acked_at, excluded.acked_at),
				payload = excluded.payload`,
			wake.id,
			conversationId,
			wake.queuedAt,
			wake.ackedAt,
			JSON.stringify(wake),
		);
	for (const artifact of source.artifacts)
		sql.exec(
			`INSERT INTO home_artifacts VALUES (?, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET payload = excluded.payload`,
			artifact.id,
			conversationId,
			artifact.createdAt,
			JSON.stringify(artifact),
		);
}

/**
 * Requests are private to the person who owns them. People the owner has
 * granted the conversation to may read it too; nobody else may. The caller
 * has already verified the actor's organization membership.
 */
export function requireHomeParticipant(
	sql: SqlStorage,
	requestId: string,
	actorUserId: string,
): KernelRequestRow {
	const row = sql
		.exec<{ payload: string; owner_user_id: string }>(
			"SELECT payload, owner_user_id FROM home_requests WHERE id = ?",
			requestId,
		)
		.toArray()[0];
	if (!row)
		throw new HomeAccessRefusal({
			code: "NOT_FOUND",
			message: "Home request not found",
		});
	const request = JSON.parse(row.payload) as KernelRequestRow;
	if (row.owner_user_id === actorUserId) return request;
	const granted =
		request.conversationId !== null &&
		sql
			.exec(
				"SELECT 1 FROM home_grants WHERE conversation_id = ? AND user_id = ?",
				request.conversationId,
				actorUserId,
			)
			.toArray().length > 0;
	if (!granted)
		throw new HomeAccessRefusal({
			code: "FORBIDDEN",
			message: "Not a participant of this Home request",
		});
	return request;
}

function parseAll<T>(rows: { payload: string }[]) {
	return rows.map((row) => JSON.parse(row.payload) as T);
}

export function readHomeView(
	sql: SqlStorage,
	request: KernelRequestRow,
): HomeRequestView {
	const events = sql
		.exec<{ payload: string }>(
			"SELECT payload FROM home_request_events WHERE request_id = ? ORDER BY version",
			request.id,
		)
		.toArray();
	const conversationId = request.conversationId;
	const pendingWakes = conversationId
		? sql
				.exec<{ payload: string }>(
					`SELECT payload FROM home_wakes
					WHERE conversation_id = ? AND acked_at IS NULL
					ORDER BY queued_at, id`,
					conversationId,
				)
				.toArray()
		: [];
	const artifacts = conversationId
		? sql
				.exec<{ payload: string }>(
					`SELECT payload FROM home_artifacts WHERE conversation_id = ?
					ORDER BY created_at, id`,
					conversationId,
				)
				.toArray()
		: [];
	return {
		request,
		events: parseAll<HomeRequestEvent>(events),
		pendingWakes: parseAll<HomeWake>(pendingWakes),
		// A classified body stays unreadable until its storage is verified.
		artifacts: parseAll<HomeArtifactRef>(artifacts).filter(
			(artifact) =>
				artifact.publicationState === null ||
				artifact.publicationState === "ready",
		),
	};
}

export function readHomeWake(
	sql: SqlStorage,
	request: KernelRequestRow,
	wakeId: string,
) {
	const row = sql
		.exec<{ payload: string; acked_at: string | null }>(
			"SELECT payload, acked_at FROM home_wakes WHERE id = ? AND conversation_id = ?",
			wakeId,
			request.conversationId ?? "",
		)
		.toArray()[0];
	if (!row)
		throw new HomeAccessRefusal({
			code: "NOT_FOUND",
			message: "Wake entry not found for this request",
		});
	return { wake: JSON.parse(row.payload) as HomeWake, ackedAt: row.acked_at };
}
