/**
 * DO-local store for one tedi's email threads, messages and artifact metadata.
 *
 * Wave 4B2 pilots `tedi_email_threads`, `tedi_email_messages`,
 * `tedi_email_attachments` and `tedi_artifacts` rows in the tedi's own Durable
 * Object SQLite, one store per owner. This module is the store only: D1 and
 * Postgres rows stay the source until a separate guarded migration copies and
 * verifies them, and nothing here routes traffic.
 *
 * What it keeps intact:
 * - Stable ids. A restored row keeps the id the old link names; the same id
 *   with different content is refused, never overwritten.
 * - Storage pointers. R2 keys, artifact `uri`, `contentDigest`, producer
 *   execution id and access envelope are stored verbatim. Bodies stay in R2.
 *
 * Checks on every call, before any read or write (same as the Wave 4B1 store):
 * wrong organization, wrong tedi, stale or expired entitlement epoch.
 * Two rules specific to this data:
 * - A classified artifact whose publication is not `ready` has its `uri`
 *   withheld, as the D1 path does.
 * - Shared summaries are a fixed projection of rows that are safe to share
 *   (trusted-sender threads, `explicit_shareable` ready artifacts). They never
 *   carry subjects, participants, addresses, previews, metadata, uris, run or
 *   conversation ids, or access envelopes, and rows that are not shareable are
 *   absent rather than redacted.
 */

import type { DoSqlRunner } from "./brain-bridge-do";
import type {
	TediEmailAttachment,
	TediEmailMessage,
	TediEmailThread,
} from "@tedix/db/schema/tedi-email";
import type { TediArtifact } from "@tedix/db/schema/cognitive-runtime";

export type MailboxArtifactDenial =
	| "wrong_tedi"
	| "wrong_organization"
	| "stale_entitlement"
	| "expired_entitlement"
	| "operation_conflict"
	| "row_conflict"
	| "orphan_row";

export class MailboxArtifactDeniedError extends Error {
	constructor(readonly code: MailboxArtifactDenial) {
		super(`Mailbox/artifact access denied: ${code}`);
		this.name = "MailboxArtifactDeniedError";
	}
}

/** Who is calling, and the entitlement it was admitted under. */
export interface MailboxArtifactAccess {
	orgId: string;
	tediId: string;
	/** Monotonic entitlement epoch from the API admission that sent this call. */
	entitlementEpoch: number;
	/** Epoch ms after which the admission no longer holds. */
	entitlementExpiresAt: number;
}

export type MailboxThreadRow = TediEmailThread;
export type MailboxMessageRow = TediEmailMessage;
export type MailboxAttachmentRow = TediEmailAttachment;
export type ArtifactRow = TediArtifact;

export interface MailboxHistory {
	threads?: MailboxThreadRow[];
	messages?: MailboxMessageRow[];
	attachments?: MailboxAttachmentRow[];
	artifacts?: ArtifactRow[];
}

export interface MailboxCounts {
	threads: number;
	messages: number;
	attachments: number;
	artifacts: number;
}

export interface SharedThreadSummary {
	id: string;
	lastMessageAt: string;
	messageCount: number;
}

export interface SharedArtifactSummary {
	id: string;
	kind: string;
	name: string;
	mimeType: string | null;
	sizeBytes: number | null;
	createdAt: string;
}

interface BodySqlRow {
	body: string;
}

type StoredTable =
	| "agent_email_threads"
	| "agent_email_messages"
	| "agent_email_attachments"
	| "agent_artifacts";

const parse = <T>(r: BodySqlRow): T => JSON.parse(r.body) as T;

/** An artifact body is only readable once a classified artifact is verified. */
const withheld = (a: ArtifactRow): ArtifactRow =>
	a.accessClassification !== null && a.publicationState !== "ready"
		? { ...a, uri: null }
		: a;

export class DoMailboxArtifactStore {
	private schemaReady = false;

	constructor(
		private readonly runner: DoSqlRunner,
		private readonly owner: { orgId: string; tediId: string },
	) {}

	private ensureSchema(): void {
		if (this.schemaReady) return;
		this.runner.sql`
			CREATE TABLE IF NOT EXISTS agent_email_threads (
				id TEXT PRIMARY KEY,
				last_message_at TEXT NOT NULL,
				status TEXT NOT NULL,
				sender_trust TEXT NOT NULL,
				body TEXT NOT NULL
			)
		`;
		this.runner.sql`
			CREATE TABLE IF NOT EXISTS agent_email_messages (
				id TEXT PRIMARY KEY,
				thread_id TEXT NOT NULL,
				created_at TEXT,
				body TEXT NOT NULL
			)
		`;
		this.runner.sql`
			CREATE INDEX IF NOT EXISTS idx_agent_email_messages_thread
				ON agent_email_messages (thread_id, created_at)
		`;
		this.runner.sql`
			CREATE TABLE IF NOT EXISTS agent_email_attachments (
				id TEXT PRIMARY KEY,
				message_id TEXT NOT NULL,
				body TEXT NOT NULL
			)
		`;
		this.runner.sql`
			CREATE TABLE IF NOT EXISTS agent_artifacts (
				id TEXT PRIMARY KEY,
				created_at TEXT NOT NULL,
				access_classification TEXT,
				publication_state TEXT,
				body TEXT NOT NULL
			)
		`;
		this.runner.sql`
			CREATE TABLE IF NOT EXISTS agent_mailbox_artifact_ops (
				op_id TEXT PRIMARY KEY,
				fingerprint TEXT NOT NULL,
				result TEXT NOT NULL
			)
		`;
		this.runner.sql`
			CREATE TABLE IF NOT EXISTS agent_mailbox_entitlement_floor (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				epoch INTEGER NOT NULL
			)
		`;
		this.schemaReady = true;
	}

	/** Deny before touching data; accept raises the persisted epoch floor. */
	private admit(access: MailboxArtifactAccess, now: number): void {
		this.ensureSchema();
		if (access.orgId !== this.owner.orgId)
			throw new MailboxArtifactDeniedError("wrong_organization");
		if (access.tediId !== this.owner.tediId)
			throw new MailboxArtifactDeniedError("wrong_tedi");
		const floor = this.floor();
		if (access.entitlementEpoch < floor)
			throw new MailboxArtifactDeniedError("stale_entitlement");
		if (access.entitlementExpiresAt <= now)
			throw new MailboxArtifactDeniedError("expired_entitlement");
		if (access.entitlementEpoch > floor) this.setFloor(access.entitlementEpoch);
	}

	private floor(): number {
		const rows = this.runner.sql<{ epoch: number }>`
			SELECT epoch FROM agent_mailbox_entitlement_floor WHERE id = 1
		`;
		return rows[0]?.epoch ?? 0;
	}

	private setFloor(epoch: number): void {
		this.runner.sql`
			INSERT INTO agent_mailbox_entitlement_floor (id, epoch) VALUES (1, ${epoch})
			ON CONFLICT (id) DO UPDATE SET epoch = MAX(epoch, excluded.epoch)
		`;
	}

	/** Make a revocation bite immediately: later calls below `epoch` are denied. */
	raiseEntitlementFloor(epoch: number): void {
		this.ensureSchema();
		this.setFloor(epoch);
	}

	private assertOwned(row: { organizationId: string; tediId: string }): void {
		if (row.organizationId !== this.owner.orgId)
			throw new MailboxArtifactDeniedError("wrong_organization");
		if (row.tediId !== this.owner.tediId)
			throw new MailboxArtifactDeniedError("wrong_tedi");
	}

	private storedBody(table: StoredTable, id: string): string | undefined {
		const rows =
			table === "agent_email_threads"
				? this.runner
						.sql<BodySqlRow>`SELECT body FROM agent_email_threads WHERE id = ${id}`
				: table === "agent_email_messages"
					? this.runner
							.sql<BodySqlRow>`SELECT body FROM agent_email_messages WHERE id = ${id}`
					: table === "agent_email_attachments"
						? this.runner
								.sql<BodySqlRow>`SELECT body FROM agent_email_attachments WHERE id = ${id}`
						: this.runner
								.sql<BodySqlRow>`SELECT body FROM agent_artifacts WHERE id = ${id}`;
		return rows[0]?.body;
	}

	private once<T>(
		opId: string,
		request: unknown,
		apply: () => T,
	): { value: T; replayed: boolean } {
		const fingerprint = JSON.stringify(request);
		const prior = this.runner.sql<{ fingerprint: string; result: string }>`
			SELECT fingerprint, result FROM agent_mailbox_artifact_ops
			WHERE op_id = ${opId}
		`[0];
		if (prior) {
			if (prior.fingerprint !== fingerprint)
				throw new MailboxArtifactDeniedError("operation_conflict");
			return { value: JSON.parse(prior.result) as T, replayed: true };
		}
		const value = apply();
		this.runner.sql`
			INSERT INTO agent_mailbox_artifact_ops (op_id, fingerprint, result)
			VALUES (${opId}, ${fingerprint}, ${JSON.stringify(value ?? null)})
		`;
		return { value, replayed: false };
	}

	/**
	 * Copy historical rows in under their original ids. Every row is checked
	 * first (owner, orphaned children, same id with different content) and
	 * nothing is written if any check fails. A row already present with the
	 * same content is left alone, so a retry or a second copy is harmless.
	 */
	restoreHistory(
		access: MailboxArtifactAccess,
		input: { opId: string; history: MailboxHistory },
		now = Date.now(),
	): { inserted: MailboxCounts; unchanged: MailboxCounts; replayed: boolean } {
		this.admit(access, now);
		const { value, replayed } = this.once(input.opId, input, () => {
			const h = input.history;
			const threads = h.threads ?? [];
			const messages = h.messages ?? [];
			const attachments = h.attachments ?? [];
			const artifacts = h.artifacts ?? [];
			for (const row of [...threads, ...messages, ...artifacts])
				this.assertOwned(row);

			const threadIds = new Set(threads.map((t) => t.id));
			const messageIds = new Set(messages.map((m) => m.id));
			for (const m of messages)
				if (
					!threadIds.has(m.threadId) &&
					this.storedBody("agent_email_threads", m.threadId) === undefined
				)
					throw new MailboxArtifactDeniedError("orphan_row");
			for (const a of attachments)
				if (
					!messageIds.has(a.messageId) &&
					this.storedBody("agent_email_messages", a.messageId) === undefined
				)
					throw new MailboxArtifactDeniedError("orphan_row");

			const inserted: MailboxCounts = {
				threads: 0,
				messages: 0,
				attachments: 0,
				artifacts: 0,
			};
			const unchanged = { ...inserted };
			// Pass 1: refuse any id that already holds different content.
			const plan = <R extends { id: string }>(
				kind: keyof MailboxCounts,
				table: StoredTable,
				rows: R[],
			): R[] => {
				const fresh: R[] = [];
				for (const row of rows) {
					const body = this.storedBody(table, row.id);
					if (body === undefined) fresh.push(row);
					else if (body !== JSON.stringify(row))
						throw new MailboxArtifactDeniedError("row_conflict");
					else unchanged[kind]++;
				}
				return fresh;
			};
			const newThreads = plan("threads", "agent_email_threads", threads);
			const newMessages = plan("messages", "agent_email_messages", messages);
			const newAttachments = plan(
				"attachments",
				"agent_email_attachments",
				attachments,
			);
			const newArtifacts = plan("artifacts", "agent_artifacts", artifacts);

			for (const t of newThreads) {
				this.runner.sql`
					INSERT INTO agent_email_threads (id, last_message_at, status, sender_trust, body)
					VALUES (${t.id}, ${t.lastMessageAt}, ${t.status}, ${t.senderTrust}, ${JSON.stringify(t)})
				`;
				inserted.threads++;
			}
			for (const m of newMessages) {
				this.runner.sql`
					INSERT INTO agent_email_messages (id, thread_id, created_at, body)
					VALUES (${m.id}, ${m.threadId}, ${m.createdAt ?? null}, ${JSON.stringify(m)})
				`;
				inserted.messages++;
			}
			for (const a of newAttachments) {
				this.runner.sql`
					INSERT INTO agent_email_attachments (id, message_id, body)
					VALUES (${a.id}, ${a.messageId}, ${JSON.stringify(a)})
				`;
				inserted.attachments++;
			}
			for (const a of newArtifacts) {
				this.runner.sql`
					INSERT INTO agent_artifacts
						(id, created_at, access_classification, publication_state, body)
					VALUES (${a.id}, ${a.createdAt}, ${a.accessClassification ?? null},
						${a.publicationState ?? null}, ${JSON.stringify(a)})
				`;
				inserted.artifacts++;
			}
			return { inserted, unchanged };
		});
		return { ...value, replayed };
	}

	/** Row counts, for parity against the source. */
	counts(access: MailboxArtifactAccess, now = Date.now()): MailboxCounts {
		this.admit(access, now);
		const n = (rows: { n: number }[]): number => rows[0]?.n ?? 0;
		return {
			threads: n(
				this.runner.sql<{
					n: number;
				}>`SELECT COUNT(*) AS n FROM agent_email_threads`,
			),
			messages: n(
				this.runner.sql<{
					n: number;
				}>`SELECT COUNT(*) AS n FROM agent_email_messages`,
			),
			attachments: n(
				this.runner.sql<{
					n: number;
				}>`SELECT COUNT(*) AS n FROM agent_email_attachments`,
			),
			artifacts: n(
				this.runner.sql<{
					n: number;
				}>`SELECT COUNT(*) AS n FROM agent_artifacts`,
			),
		};
	}

	getThread(
		access: MailboxArtifactAccess,
		id: string,
		now = Date.now(),
	): MailboxThreadRow | null {
		this.admit(access, now);
		const r = this.runner.sql<BodySqlRow>`
			SELECT body FROM agent_email_threads WHERE id = ${id}
		`[0];
		return r ? parse<MailboxThreadRow>(r) : null;
	}

	listThreads(
		access: MailboxArtifactAccess,
		now = Date.now(),
	): MailboxThreadRow[] {
		this.admit(access, now);
		return this.runner.sql<BodySqlRow>`
				SELECT body FROM agent_email_threads ORDER BY last_message_at DESC, id ASC
			`.map((r) => parse<MailboxThreadRow>(r));
	}

	getMessage(
		access: MailboxArtifactAccess,
		id: string,
		now = Date.now(),
	): {
		message: MailboxMessageRow;
		attachments: MailboxAttachmentRow[];
	} | null {
		this.admit(access, now);
		const r = this.runner.sql<BodySqlRow>`
			SELECT body FROM agent_email_messages WHERE id = ${id}
		`[0];
		if (!r) return null;
		const attachments = this.runner.sql<BodySqlRow>`
				SELECT body FROM agent_email_attachments WHERE message_id = ${id} ORDER BY id ASC
			`.map((a) => parse<MailboxAttachmentRow>(a));
		return { message: parse<MailboxMessageRow>(r), attachments };
	}

	listMessages(
		access: MailboxArtifactAccess,
		threadId: string,
		now = Date.now(),
	): MailboxMessageRow[] {
		this.admit(access, now);
		return this.runner.sql<BodySqlRow>`
				SELECT body FROM agent_email_messages WHERE thread_id = ${threadId}
				ORDER BY created_at ASC, id ASC
			`.map((r) => parse<MailboxMessageRow>(r));
	}

	getArtifact(
		access: MailboxArtifactAccess,
		id: string,
		now = Date.now(),
	): ArtifactRow | null {
		this.admit(access, now);
		const r = this.runner.sql<BodySqlRow>`
			SELECT body FROM agent_artifacts WHERE id = ${id}
		`[0];
		return r ? withheld(parse<ArtifactRow>(r)) : null;
	}

	listArtifacts(
		access: MailboxArtifactAccess,
		now = Date.now(),
	): ArtifactRow[] {
		this.admit(access, now);
		return this.runner.sql<BodySqlRow>`
				SELECT body FROM agent_artifacts ORDER BY created_at DESC, id ASC
			`.map((r) => withheld(parse<ArtifactRow>(r)));
	}

	/**
	 * What a shared view may show. Only trusted-sender threads and
	 * `explicit_shareable` artifacts that are ready appear, with a fixed set of
	 * fields chosen here, not stripped from the full row.
	 */
	sharedSummary(
		access: MailboxArtifactAccess,
		now = Date.now(),
	): { threads: SharedThreadSummary[]; artifacts: SharedArtifactSummary[] } {
		this.admit(access, now);
		const threads = this.runner.sql<{
			id: string;
			last_message_at: string;
			message_count: number;
		}>`
				SELECT t.id AS id, t.last_message_at AS last_message_at,
					(SELECT COUNT(*) FROM agent_email_messages m WHERE m.thread_id = t.id) AS message_count
				FROM agent_email_threads t
				WHERE t.sender_trust = 'trusted' AND t.status = 'open'
				ORDER BY t.last_message_at DESC, t.id ASC
			`.map((r) => ({
			id: r.id,
			lastMessageAt: r.last_message_at,
			messageCount: r.message_count,
		}));
		const artifacts = this.runner.sql<BodySqlRow>`
				SELECT body FROM agent_artifacts
				WHERE access_classification = 'explicit_shareable' AND publication_state = 'ready'
				ORDER BY created_at DESC, id ASC
			`.map((r) => {
			const a = parse<ArtifactRow>(r);
			return {
				id: a.id,
				kind: a.kind,
				name: a.name,
				mimeType: a.mimeType,
				sizeBytes: a.sizeBytes,
				createdAt: a.createdAt,
			};
		});
		return { threads, artifacts };
	}
}
