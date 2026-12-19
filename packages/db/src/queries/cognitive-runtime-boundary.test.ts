import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { tediApprovalRequests } from "../schema/approvals";
import { auditEvents } from "../schema/audit-events";
import { chatDispatchIdempotency } from "../schema/chat-dispatch-idempotency";
import { kernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import { kernelWakeQueue } from "../schema/kernel-child-run-coordination";
import { tediArtifacts } from "../schema/tedi-artifacts";
import { tediRuntimeEvents } from "../schema/runtime-event-ledgers";
import {
	policyPacks,
	runtimeProfiles,
	workspaceTemplateSets,
} from "../schema/control-plane";
import { organizations } from "../schema/organizations";
import { tediSessionStates } from "../schema/tedi-sessions";
import { tedis } from "../schema/tedis";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import {
	claimTediArtifact,
	enqueueKernelChildWake,
	getMappedDispatchRunId,
	getTediArtifact,
	listTediApprovalRequests,
	listTediArtifacts,
	markTediArtifactPublished,
	patchOldestQueuedDispatchRunId,
} from "./cognitive-runtime";
import { findOrphanRuns } from "./tedi-orphan-runs";
import {
	getLatestTediConversationCompactionEvent,
	isTediConversationDeleted,
	listTediConversationIndexRows,
	listTediConversationTranscriptRows,
} from "./tedi-conversations";
import {
	insertTediRuntimeEvent,
	type TediRuntimeEventInsert,
} from "./tedi-runtime-events";
import { listTediObservabilityRows } from "./tedi-observability";
import { upsertChatDispatchIdempotency } from "./chat-dispatch";

function fixture(): { db: DbClient; sqlite: DatabaseSync } {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(
		schemaDdl(
			organizations,
			runtimeProfiles,
			policyPacks,
			workspaceTemplateSets,
			tedis,
			tediRuntimeEvents,
			tediArtifacts,
			chatDispatchIdempotency,
			kernelWakeQueue,
			kernelRuntimeRuns,
			tediApprovalRequests,
			tediSessionStates,
			auditEvents,
		),
	);
	sqlite.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('org-1', 'One', 'one'),
			('org-2', 'Two', 'two');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES
			('tedi-1', 'org-1', 'One', 'one'),
			('tedi-2', 'org-2', 'Two', 'two');
	`);
	return { db: createDbClient(createD1Facade(sqlite)), sqlite };
}

type EventInput = Omit<
	TediRuntimeEventInsert,
	"id" | "organizationId" | "tediId" | "runtimeBackend"
> & { organizationId?: string; tediId?: string };

/** Inserts a runtime event for org-1/tedi-1 unless the input names another tenant. */
function event(db: DbClient, id: string, input: EventInput) {
	return insertTediRuntimeEvent(db, {
		organizationId: "org-1",
		tediId: "tedi-1",
		runtimeBackend: "cloudflare-agents",
		...input,
		id,
	});
}

const otherTenant = { organizationId: "org-2", tediId: "tedi-2" };

type EvidencePayload = TediRuntimeEventInsert["payload"];
type EvidenceCase = [
	kind: "message.completed" | "artifact.created",
	payload: EvidencePayload,
	success: boolean,
];
const messageEvidence: Array<[EvidencePayload, boolean]> = [
	[undefined, true],
	[{ role: "assistant", content: "Done" }, true],
	[{ status: null, error: null }, true],
	[{ status: "completed" }, true],
	[{ status: "failed" }, false],
	[{ status: "error" }, false],
	[{ status: "canceled" }, false],
	[{ status: "cancelled" }, false],
	[{ status: "FAILED" }, false],
	[{ error: "provider failed" }, false],
	[{ error: "" }, false],
	[{ error: { message: "provider failed" } }, false],
];
const subprocess = (eventType: string, exitCode: number): EvidencePayload => ({
	artifact: { metadata: { eventType, exitCode } },
});
const artifactEvidence: EvidencePayload[] = [
	undefined,
	subprocess("workstation.process.completed", 0),
	subprocess("workstation.process.failed", 1),
];

describe("cognitive runtime query boundary", () => {
	it("honours a long workflow round heartbeat and sweeps it after liveness stops", async () => {
		const { db, sqlite } = fixture();
		try {
			const runId = "silent-round";
			await event(db, "round-start", {
				runId,
				kind: "run.started",
				createdAt: "2026-08-01T00:00:00.000Z",
			});
			await event(db, "round-heartbeat", {
				runId,
				kind: "message.progress",
				payload: { operation: "workflow_turn_heartbeat" },
				createdAt: "2026-08-01T00:19:00.000Z",
			});
			for (const organizationId of [undefined, "org-1"]) {
				const sweep = (now: string) =>
					findOrphanRuns(db, { organizationId, now: new Date(now) });
				await expect(sweep("2026-08-01T00:20:00.000Z")).resolves.toEqual([]);
				await expect(sweep("2026-08-01T00:32:00.000Z")).resolves.toMatchObject([
					{ runId, succeededLost: false },
				]);
			}
		} finally {
			sqlite.close();
		}
	});

	it.each<EvidenceCase>([
		...messageEvidence.map(([payload, success]): EvidenceCase => [
			"message.completed",
			payload,
			success,
		]),
		...artifactEvidence.map((payload): EvidenceCase => [
			"artifact.created",
			payload,
			false,
		]),
	])(
		"uses only successful message evidence for direct and mapped orphan runs: %s %j",
		async (kind, payload, success) => {
			const { db } = fixture();
			const conversationId = "agent:main:orphan";
			for (const runId of ["direct", "dispatch"]) {
				await event(db, `${runId}:started`, {
					conversationId,
					runId,
					kind: "run.started",
					createdAt: "2026-08-01T00:00:00.000Z",
				});
			}
			await upsertChatDispatchIdempotency(db, {
				idempotencyKey: "dispatch",
				organizationId: "org-1",
				tediId: "tedi-1",
				conversationId,
				createdAt: "2026-08-01T00:00:00.000Z",
			});
			await patchOldestQueuedDispatchRunId(db, {
				tediId: "tedi-1",
				conversationId,
				runId: "mapped",
				cutoff: "2026-07-31T23:59:00.000Z",
				mappedAt: "2026-08-01T00:01:00.000Z",
			});
			for (const runId of ["direct", "mapped"]) {
				await event(db, `${runId}:evidence`, {
					conversationId,
					runId,
					kind,
					payload,
					createdAt: "2026-08-01T00:01:00.000Z",
				});
			}
			const candidates = await findOrphanRuns(db, {
				now: new Date("2026-08-01T00:20:00.000Z"),
				organizationId: "org-1",
			});
			expect(
				candidates.find((row) => row.runId === "direct")?.succeededLost,
			).toBe(success);
			expect(candidates.some((row) => row.runId === "dispatch")).toBe(!success);
		},
	);

	it("excludes terminated runs and scopes orphan results to the tenant", async () => {
		const { db } = fixture();
		await event(db, "started-orphan", {
			runId: "run-orphan",
			kind: "run.started",
			createdAt: "2026-08-01T00:00:00.000Z",
		});
		await event(db, "started-terminal", {
			runId: "run-terminal",
			kind: "run.started",
			createdAt: "2026-08-01T00:00:00.000Z",
		});
		await event(db, "terminal", {
			runId: "run-terminal",
			kind: "run.failed",
			createdAt: "2026-08-01T00:02:00.000Z",
		});
		await event(db, "started-other-org", {
			...otherTenant,
			runId: "run-other-org",
			kind: "run.started",
			createdAt: "2026-08-01T00:00:00.000Z",
		});
		await expect(
			findOrphanRuns(db, {
				now: new Date("2026-08-01T00:20:00.000Z"),
				organizationId: "org-1",
				limit: 10,
			}),
		).resolves.toMatchObject([
			{ runId: "run-orphan", organizationId: "org-1" },
		]);
	});

	it("requires both tenant and tedi predicates for observability rows", async () => {
		const { db, sqlite } = fixture();
		await event(db, "observability-target", {
			kind: "tool.failed",
			payload: { toolName: "target_tool", input: "private" },
			createdAt: "2026-09-03T00:30:00.000Z",
		});
		await event(db, "observability-other-tedi", {
			...otherTenant,
			kind: "tool.failed",
			payload: { toolName: "other_tool", input: "other private" },
			createdAt: "2026-09-03T00:31:00.000Z",
		});
		sqlite.exec(`
			INSERT INTO audit_events (
				id, organization_id, actor_id, actor_type, action,
				resource_type, resource_id, metadata, timestamp
			) VALUES
				('audit-target', 'org-1', 'tedi-1', 'tedi', 'mcp.tool.execute',
				 'tool', 'target_tool', '{"private":"target"}', 1788395400),
				('audit-wrong-org', 'org-2', 'tedi-1', 'tedi', 'mcp.tool.execute',
				 'tool', 'other_tool', '{"private":"other"}', 1788395460),
				('audit-wrong-actor', 'org-1', 'user-1', 'user', 'mcp.tool.execute',
				 'tool', 'user_tool', NULL, 1788395520);
		`);
		const rows = (organizationId: string) =>
			listTediObservabilityRows(db, {
				organizationId,
				tediId: "tedi-1",
				from: "2026-09-03T00:00:00.000Z",
				to: "2026-09-03T01:00:00.000Z",
				limit: 10,
			});

		const target = await rows("org-1");
		expect(target.runtimeEvents.map((row) => row.id)).toEqual([
			"observability-target",
		]);
		expect(target.auditEvents.map((row) => row.id)).toEqual(["audit-target"]);
		await expect(rows("org-2")).resolves.toMatchObject({
			runtimeEvents: [],
			auditEvents: [],
		});
	});

	it("keeps classified artifact claims immutable across retries and legacy upserts", async () => {
		const { db } = fixture();
		const claim = {
			id: "artifact-derived",
			organizationId: "org-1",
			tediId: "tedi-1",
			conversationId: "conversation-1",
			runId: "run-1",
			messageId: "message-1",
			kind: "file" as const,
			name: "report.txt",
			mimeType: "text/plain",
			uri: "r2://immutable/report.txt",
			sizeBytes: 5,
			metadata: { contentSha256: "a".repeat(64) },
			accessClassification: "source_derived" as const,
			contentDigest: "a".repeat(64),
			producerExecutionId: "execution-1",
			accessEnvelope: '{"version":1,"sources":[]}',
			createdAt: "2026-09-22T00:00:00.000Z",
		};
		const created = async (
			input: typeof claim | Omit<typeof claim, "createdAt">,
		) => (await claimTediArtifact(db, input)).created;
		expect(await created(claim)).toBe(true);
		expect(await created(claim)).toBe(false);
		const { createdAt: _createdAt, ...withoutTimestamp } = claim;
		const otherId = { ...withoutTimestamp, id: "artifact-without-created-at" };
		expect(await created(otherId)).toBe(true);
		expect(await created(otherId)).toBe(false);
		expect(await created(withoutTimestamp)).toBe(false);
		for (const conflict of [
			{ ...claim, createdAt: "2026-09-22T00:00:01.000Z" },
			{ ...claim, name: "changed.txt" },
		]) {
			await expect(claimTediArtifact(db, conflict)).rejects.toThrow(
				"owned by another tedi",
			);
		}
		await expect(
			getTediArtifact(db, { organizationId: "org-1", artifactId: claim.id }),
		).resolves.toMatchObject({
			name: "report.txt",
			accessClassification: "source_derived",
		});
	});

	it("publishes only the exact pending artifact claim", async () => {
		const { db } = fixture();
		const claim = {
			id: "artifact-unpublished",
			organizationId: "org-1",
			tediId: "tedi-1",
			kind: "file" as const,
			name: "report.txt",
			uri: "r2://immutable/report.txt",
			accessClassification: "source_derived" as const,
			contentDigest: "a".repeat(64),
			publicationState: "pending" as const,
			createdAt: "2026-09-22T00:00:00.000Z",
		};
		await claimTediArtifact(db, claim);
		const publish = (contentDigest: string) =>
			markTediArtifactPublished(db, {
				id: claim.id,
				organizationId: claim.organizationId,
				tediId: claim.tediId,
				contentDigest,
			});
		await expect(publish("b".repeat(64))).resolves.toBeNull();
		await expect(publish(claim.contentDigest)).resolves.toMatchObject({
			publicationState: "ready",
		});
		await expect(
			getTediArtifact(db, {
				organizationId: claim.organizationId,
				artifactId: claim.id,
			}),
		).resolves.toMatchObject({ publicationState: "ready" });
	});

	it("keeps correlated run-state lookups on the run-and-kind covering index", () => {
		const { sqlite } = fixture();
		const plan = sqlite
			.prepare(`
				EXPLAIN QUERY PLAN
				SELECT id
				FROM tedi_runtime_events started
				WHERE started.kind = 'run.started'
					AND NOT EXISTS (
						SELECT 1 FROM tedi_runtime_events terminal
						WHERE terminal.tedi_id = started.tedi_id
							AND terminal.run_id = started.run_id
							AND terminal.kind IN (
								'run.completed', 'run.failed', 'run.canceled'
							)
					)
			`)
			.all()
			.map((row) => row.detail);

		expect(plan).toContain(
			"SEARCH terminal USING COVERING INDEX idx_tedi_runtime_events_run_kind_created (tedi_id=? AND run_id=? AND kind=?)",
		);
	});

	it("keeps transcript and conversation reads scoped and honors soft deletion", async () => {
		const { db, sqlite } = fixture();
		const conversationId = "agent:main:one";
		const scope = { organizationId: "org-1", tediId: "tedi-1" };
		await event(db, "event-user", {
			conversationId,
			runId: "run-1",
			kind: "message.received",
			payload: { content: "hello" },
			createdAt: "2026-08-01T00:00:00.000Z",
		});
		await event(db, "event-assistant", {
			conversationId,
			runId: "run-1",
			kind: "message.completed",
			payload: { content: "hi" },
			createdAt: "2026-08-01T00:01:00.000Z",
		});
		await event(db, "event-other-org", {
			...otherTenant,
			conversationId,
			kind: "message.received",
			createdAt: "2026-08-01T00:02:00.000Z",
		});

		await expect(
			listTediConversationTranscriptRows(db, {
				...scope,
				conversationId,
				limit: 10,
			}),
		).resolves.toMatchObject([{ id: "event-assistant" }, { id: "event-user" }]);
		await expect(
			listTediConversationIndexRows(db, { ...scope, limit: 10 }),
		).resolves.toMatchObject([{ id: "event-assistant" }]);

		sqlite.exec(`
			INSERT INTO tedi_session_states (
				id, organization_id, tedi_id, user_id, session_key, deleted_at,
				created_at, updated_at
			) VALUES (
				'state-1', 'org-1', 'tedi-1', 'user-1',
				'agent:main:one', '2026-08-01T00:03:00.000Z',
				'2026-08-01T00:00:00.000Z', '2026-08-01T00:03:00.000Z'
			);
		`);
		await expect(
			isTediConversationDeleted(db, { ...scope, conversationId }),
		).resolves.toBe(true);
		await expect(
			listTediConversationIndexRows(db, { ...scope, limit: 10 }),
		).resolves.toEqual([]);
	});

	it("returns only the latest compaction event for the requested tedi conversation", async () => {
		const { db } = fixture();
		const compaction = (
			id: string,
			conversationId: string,
			createdAt: string,
			tenant?: typeof otherTenant,
		) =>
			event(db, id, {
				...tenant,
				conversationId,
				kind: "context.compacted",
				payload: {
					summary: id,
					firstKeptEntryId: `${id}:kept`,
					tokensBefore: 1_000,
				},
				createdAt,
			});
		await compaction(
			"target-old",
			"agent:main:one",
			"2026-08-01T00:01:00.000Z",
		);
		await compaction(
			"target-new",
			"agent:main:one",
			"2026-08-01T00:04:00.000Z",
		);
		await compaction(
			"other-conversation",
			"agent:main:other",
			"2026-08-01T00:05:00.000Z",
		);
		await compaction(
			"other-tedi",
			"agent:main:one",
			"2026-08-01T00:06:00.000Z",
			otherTenant,
		);

		await expect(
			getLatestTediConversationCompactionEvent(db, {
				organizationId: "org-1",
				tediId: "tedi-1",
				conversationId: "agent:main:one",
			}),
		).resolves.toEqual({
			payload: {
				summary: "target-new",
				firstKeptEntryId: "target-new:kept",
				tokensBefore: 1_000,
			},
			createdAt: "2026-08-01T00:04:00.000Z",
		});
	});

	it("preserves idempotency, wake, approval, and artifact semantics on D1", async () => {
		const { db, sqlite } = fixture();
		await upsertChatDispatchIdempotency(db, {
			idempotencyKey: "dispatch-1",
			tediId: "tedi-1",
			organizationId: "org-1",
			conversationId: "agent:main:one",
			createdAt: "2026-08-01T00:00:00.000Z",
		});
		await expect(
			patchOldestQueuedDispatchRunId(db, {
				tediId: "tedi-1",
				conversationId: "agent:main:one",
				runId: "run-1",
				cutoff: "2026-07-31T23:59:00.000Z",
				mappedAt: "2026-08-01T00:01:00.000Z",
			}),
		).resolves.toBe(1);
		await expect(
			getMappedDispatchRunId(db, {
				tediId: "tedi-1",
				idempotencyKey: "dispatch-1",
			}),
		).resolves.toBe("run-1");

		const wake = {
			id: "wake-1",
			organizationId: "org-1",
			parentConversationId: "home:one",
			childRunId: "run-1",
			childStatus: "completed",
			queuedAt: "2026-08-01T00:02:00.000Z",
		} as const;
		await enqueueKernelChildWake(db, wake);
		await enqueueKernelChildWake(db, wake);
		expect(
			sqlite.prepare("SELECT count(*) AS count FROM kernel_wake_queue").get(),
		).toMatchObject({ count: 1 });

		sqlite.exec(`
			INSERT INTO tedi_approval_requests (
				id, tedi_id, org_id, action_type, description, payload,
				status, created_at, expires_at
			) VALUES
				('approval-1', 'tedi-1', 'org-1', 'deploy', 'Deploy', '{}',
				 'pending', '2026-08-01T00:01:00.000Z', '2026-08-02T00:00:00.000Z'),
				('approval-2', 'tedi-2', 'org-2', 'deploy', 'Other', '{}',
				 'pending', '2026-08-01T00:02:00.000Z', '2026-08-02T00:00:00.000Z');
		`);
		await expect(
			listTediApprovalRequests(db, {
				tediId: "tedi-1",
				organizationId: "org-1",
				status: "pending",
				limit: 10,
			}),
		).resolves.toMatchObject([{ id: "approval-1" }]);

		const artifact = {
			id: "artifact-1",
			organizationId: "org-1",
			tediId: "tedi-1",
			kind: "file",
			name: "before.txt",
			uri: "r2://before",
			createdAt: "2026-08-01T00:00:00.000Z",
		} as const;
		await claimTediArtifact(db, artifact);
		const { organizationId, tediId, id: artifactId } = artifact;
		await expect(
			getTediArtifact(db, { organizationId, tediId, artifactId }),
		).resolves.toMatchObject(artifact);
		await expect(
			getTediArtifact(db, { organizationId: "org-2", artifactId }),
		).resolves.toBeNull();
		await expect(
			listTediArtifacts(db, { organizationId, tediId: "tedi-2", limit: 10 }),
		).resolves.toEqual([]);
	});
});
