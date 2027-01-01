import { workspaceFileKey } from "@tedix/api-contract/schemas/workspace-files";
import { attachWorkItemSource } from "@tedix/db/queries/work-item-sources/attach";
import { withSignIn } from "@tedix/db/test/sign-in-identity";
import type { TenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import { TenantDataPort } from "../src/data-port-tenant";

vi.mock("cloudflare:workers", () => ({
	DurableObject: class {},
	WorkerEntrypoint: class {},
	env: {},
}));

// Data port reads and writes whose core queries are native Postgres.
const organizationId = "org_port_fixture";
const workspaceId = "workspace_port_fixture";
const unused = () => {
	throw new Error("Unexpected storage access");
};
const unavailableTenant = new Proxy({} as TenantStoreDb, { get: unused });

/** Table shapes only: no writer triggers or foreign keys. */
async function corePostgres() {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	await fixture.engine.exec("SET session_replication_role = replica");
	return fixture;
}

function port(
	overrides: Partial<ConstructorParameters<typeof TenantDataPort>[0]> &
		Pick<ConstructorParameters<typeof TenantDataPort>[0], "core">,
) {
	const bucket = { get: unused, put: unused };
	return new TenantDataPort({
		organizationId,
		workspaceId,
		tenant: unavailableTenant,
		bucket,
		workspaceFiles: bucket,
		actorKind: "user",
		validateAppSource: unused,
		assertWorkspaceAuthority: async () => {},
		commitOutput: unused,
		commitResource: unused,
		notifyOutputRevision: unused,
		...overrides,
	});
}

describe("workspace agent data storage on Postgres", () => {
	test("shows a linked factory's failed epoch ahead of the successful restart", async () => {
		const { db, engine } = await corePostgres();
		const now = new Date();
		const earlier = new Date(now.getTime() - 86_400_000).toISOString();
		const originalStart = now.toISOString().slice(0, 10) + "T00:00:00.000Z";
		const message = "Request timed out after 15000ms";
		const failureKey = "track-restarted/bodies/step-failure";
		const failure = JSON.stringify({ executionEpoch: 0, error: { message } });
		const insert = (
			table: string,
			columns: string,
			...rows: (string | number | null)[][]
		) =>
			Promise.all(
				rows.map((row) =>
					engine.query(
						`INSERT INTO ${table} (${columns}) VALUES (${row.map((_, i) => `$${i + 1}`)})`,
						row,
					),
				),
			);
		await insert(
			"os_workspaces",
			"id, organization_id, name, created_by_kind, created_by_id",
			[workspaceId, organizationId, "Factory reports", "user", "fixture"],
		);
		await insert(
			"skill_entries",
			"id, organization_id, title, slug, lifecycle_state, content, created_at, updated_at",
			...[
				["tracker", "Track replies", "track"],
				["unrelated", "Other factory", "other"],
			].map(([id, title, slug]) => [
				id!,
				organizationId,
				title!,
				slug!,
				"active",
				"Fixture",
				earlier,
				earlier,
			]),
		);
		await insert(
			"skill_schedules",
			"id, organization_id, skill_id, cron, enabled, next_fire_at, tedi_id, params, created_at, updated_at",
			...[
				["track-schedule", "tracker"],
				["other-schedule", "unrelated"],
			].map(([id, skillId]) => [
				id!,
				organizationId,
				skillId!,
				"0 7 * * *",
				"true",
				now.toISOString(),
				"tedi",
				"{}",
				earlier,
				earlier,
			]),
		);
		await insert(
			"skill_runs",
			"id, organization_id, skill_id, skill_revision, tedi_id, workflow_instance_id, execution_epoch, status, started_at, completed_at, created_by, runtime_environment",
			...[
				["track-restarted", 1, now.toISOString()] as const,
				["track-done", 0, earlier] as const,
			].map(([id, epoch, at]) => [
				id,
				organizationId,
				"tracker",
				1,
				"tedi",
				id,
				epoch,
				"completed",
				at,
				at,
				"schedule",
				"production",
			]),
		);
		await insert(
			"workspace_output_index",
			"id, revision_id, organization_id, workspace_id, skill_id, skill_run_id, revision_created_at, output_id, revision, output_kind, title, status, output_created_by_kind, output_created_by_id, output_created_at, revision_created_by_kind, revision_created_by_id, updated_at",
			[
				"track-index",
				"track-revision",
				organizationId,
				workspaceId,
				"tracker",
				"track-done",
				earlier,
				"track-output",
				1,
				"document",
				"Report",
				"active",
				"tedi",
				"tedi",
				earlier,
				"tedi",
				"tedi",
				earlier,
			],
		);
		const artifact = (
			id: string,
			path: string,
			outcome: string,
			content: string | null,
			key: string | null,
			size: number,
			at: string,
			attempt = 1,
		) =>
			insert(
				"skill_run_artifacts",
				"id, run_id, path, outcome, content_inline, content_r2_key, size_bytes, attempt, created_at",
				[id, "track-restarted", path, outcome, content, key, size, attempt, at],
			);
		await artifact(
			"started",
			"epochs/0/started.json",
			"success",
			"{}",
			null,
			2,
			originalStart,
		);
		await artifact(
			"failed",
			"epochs/0/failed.json",
			"success",
			JSON.stringify({
				terminalFingerprint: await sha256Hex("error:Workflow execution failed"),
			}),
			null,
			100,
			now.toISOString(),
		);
		await artifact(
			"step",
			"epochs/0/steps/x:write-current-ledger/1/attempts/1.json",
			"failure",
			null,
			failureKey,
			failure.length,
			new Date(now.getTime() - 2000).toISOString(),
		);
		await artifact(
			"later-recovered",
			"outputs/x:different-step.error.json",
			"failure",
			JSON.stringify({ executionEpoch: 1, error: { message } }),
			null,
			100,
			now.toISOString(),
		);
		const data = port({
			core: db,
			actorKind: "tedi",
			workspaceFiles: {
				get: async (key: string) =>
					key === failureKey ? { text: async () => failure } : null,
				put: unused,
			} as never,
		});
		expect((await data.factoryHealth({})).factories).toEqual([
			expect.objectContaining({
				slug: "track",
				runs: [
					expect.objectContaining({
						runId: "track-restarted",
						executionEpoch: 0,
						status: "failed",
						firedAt: originalStart,
						error: expect.stringContaining(message),
						failedStep: expect.stringContaining("write-current-ledger"),
					}),
					expect.objectContaining({
						runId: "track-restarted",
						executionEpoch: 1,
						status: "completed",
						failedStep: null,
					}),
					expect.objectContaining({
						runId: "track-done",
						status: "completed",
						failedStep: null,
					}),
				],
			}),
		]);

		await artifact(
			"retry",
			"epochs/0/steps/x:write-current-ledger/1/attempts/2.json",
			"success",
			"{}",
			null,
			2,
			new Date(now.getTime() - 1000).toISOString(),
			2,
		);
		const retryHealth = await data.factoryHealth({});
		expect(retryHealth.factories[0]?.runs[0]).toMatchObject({
			runId: "track-restarted",
			executionEpoch: 0,
			status: "failed",
			error: null,
			failedStep: null,
		});
	});

	test("queues stops for Devin and follow-ups only for Codex, for a member who may read the Work", async () => {
		const { db, engine } = await corePostgres();
		const conversationId = "run-chat";
		const userId = "run-owner";
		const now = new Date().toISOString();
		const expiresAt = new Date(Date.now() + 60_000).toISOString();
		await engine.query(
			"INSERT INTO os_workspaces (id, organization_id, name, status, visibility, owner_user_id, created_by_kind, created_by_id) VALUES ($1, $2, 'Runs', 'active', 'private', $3, 'user', $3)",
			[workspaceId, organizationId, userId],
		);
		const sender = {
			core: db,
			actingUserId: userId,
			conversationId,
			agentTurnId: "run-chat-turn",
		};
		const data = port(sender);
		const projectId = crypto.randomUUID();
		async function seedRun(harness: "devin" | "codex") {
			const workItemId = crypto.randomUUID();
			const attemptId = crypto.randomUUID();
			await engine.query(
				"INSERT INTO work_items (id, org_id, title, disposition, executor_type, executor_id, accountable_owner_type, accountable_owner_id, source_session_key, admission_spec_revision, created_at, updated_at, project_id) VALUES ($1, $2, 'Run', 'accepted', 'external_agent', $3, 'user', $4, $5, 'test', $6, $6, $7)",
				[
					workItemId,
					organizationId,
					harness,
					userId,
					`workspace:${workspaceId}:${conversationId}`,
					now,
					projectId,
				],
			);
			await engine.query(
				"INSERT INTO work_attempts (id, work_item_id, org_id, executor_type, executor_id, runtime_state, attempt_number, started_at, heartbeat_at, expires_at, metadata, executor_session_id, external_session_key) VALUES ($1, $2, $3, 'external_agent', $4, 'running', 1, $5, $5, $6, $7, $1, $1)",
				[
					attemptId,
					workItemId,
					organizationId,
					harness,
					now,
					expiresAt,
					JSON.stringify({ agentHarness: harness }),
				],
			);
			return { workItemId, attemptId };
		}
		const devin = await seedRun("devin");
		const codex = await seedRun("codex");
		const message = "Please also update docs";
		const expectRefused = async (
			from: TenantDataPort,
			{ workItemId }: { workItemId: string },
			reason: RegExp,
		) => {
			await expect(from.stopRun({ workItemId })).rejects.toThrow(reason);
			await expect(
				from.sendRunMessage({ workItemId, message }),
			).rejects.toThrow(reason);
		};
		// Build access to the workspace alone does not let a sender read its Work.
		await expectRefused(data, codex, /active organization membership/);
		await engine.query(
			`${withSignIn("'run-owner-id'", "$2")}
			INSERT INTO organization_members (id, organization_id, user_id, email, role, status, kind) VALUES ('run-member', $1, 'run-owner-id', 'owner@example.test', 'member', 'active', 'human')`,
			[organizationId, userId],
		);
		// Nor may a member steer a run in a project they cannot read.
		await expectRefused(
			port({ ...sender, excludedWorkProject: async () => projectId }),
			codex,
			/not started in this conversation/,
		);
		await expect(
			data.sendRunMessage({ workItemId: devin.workItemId, message }),
		).rejects.toThrow(/do not accept follow-ups/);
		await data.stopRun({ workItemId: devin.workItemId });
		await data.sendRunMessage({ workItemId: codex.workItemId, message });

		const { rows } = await engine.query(
			"SELECT attempt_id, kind, body FROM work_attempt_messages ORDER BY kind",
		);
		expect(rows).toEqual([
			{ attempt_id: codex.attemptId, kind: "follow_up", body: message },
			{ attempt_id: devin.attemptId, kind: "stop", body: "" },
		]);
	});

	test("a shared workspace can only reach Work in projects it links", async () => {
		const { db, engine } = await corePostgres();
		const userId = "shared-owner";
		const linked = crypto.randomUUID();
		const other = crypto.randomUUID();
		await engine.query(
			"INSERT INTO os_workspaces (id, organization_id, name, status, visibility, owner_user_id, created_by_kind, created_by_id) VALUES ($1, $2, 'Shared', 'active', 'organization', $3, 'user', $3)",
			[workspaceId, organizationId, userId],
		);
		await engine.query(
			`${withSignIn("'shared-owner-id'", "$2")}
			INSERT INTO organization_members (id, organization_id, user_id, email, role, status, kind) VALUES ('shared-member', $1, 'shared-owner-id', 'owner@example.test', 'owner', 'active', 'human')`,
			[organizationId, userId],
		);
		await engine.query(
			"INSERT INTO os_workspace_projects (id, organization_id, workspace_id, project_id, status, created_by_kind, created_by_id) VALUES ($1, $2, $3, $4, 'active', 'user', $5)",
			[crypto.randomUUID(), organizationId, workspaceId, linked, userId],
		);
		const items = [linked, other].map((projectId) => ({
			id: crypto.randomUUID(),
			projectId,
		}));
		for (const item of items)
			await engine.query(
				"INSERT INTO work_items (id, org_id, title, disposition, accountable_owner_type, accountable_owner_id, admission_spec_revision, created_at, updated_at, project_id) VALUES ($1, $2, 'Item', 'proposed', 'user', $3, 'test', now()::text, now()::text, $4)",
				[item.id, organizationId, userId, item.projectId],
			);
		const [mine, theirs] = items.map((item) => item.id);
		const files = new Map<string, R2ObjectBody>();
		const image = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
		async function attach(workItemId: string, filename: string) {
			const fileId = crypto.randomUUID();
			const now = new Date().toISOString();
			const file = {
				fileId,
				filename,
				mimeType: "image/png",
				size: image.length,
			};
			await attachWorkItemSource(db, {
				id: crypto.randomUUID(),
				orgId: organizationId,
				workItemId,
				provider: "tedix-task-file",
				externalId: fileId,
				kind: "file",
				title: filename,
				metadata: { mimeType: file.mimeType, size: file.size },
				now,
			});
			const key = workspaceFileKey(organizationId, workItemId, fileId);
			files.set(key + ".json", {
				json: async () => ({
					...file,
					organizationId,
					workspaceId: workItemId,
					resourceId: fileId,
					createdByKind: "user",
					createdById: userId,
					createdAt: now,
					expiresAt: now,
					mimeValidated: true,
					taskFile: true,
				}),
			} as R2ObjectBody);
			files.set(key, {
				size: image.length,
				arrayBuffer: async () => image.buffer,
			} as R2ObjectBody);
			return file;
		}
		const photo = await attach(mine!, "shelf.png");
		const hidden = await attach(theirs!, "hidden.png");
		const data = port({
			core: db,
			actingUserId: userId,
			conversationId: "shared-chat",
			agentTurnId: "shared-turn",
			workspaceFiles: { get: async (key: string) => files.get(key) ?? null },
		});
		expect((await data.getWork(mine!)).taskFiles).toMatchObject([
			{ ...photo, filename: expect.stringContaining("shelf.png") },
		]);
		expect(
			await data.openWorkFile({ workItemId: mine, fileId: photo.fileId }, 1024),
		).toMatchObject({
			image: {
				resourceId: photo.fileId,
				mimeType: "image/png",
				data: image.toBase64(),
			},
		});
		await expect(data.getWork(theirs!)).rejects.toThrow(/reachable/);
		await expect(
			data.openWorkFile({ workItemId: theirs, fileId: hidden.fileId }, 1024),
		).rejects.toThrow(/reachable/);
		await expect(
			data.openWorkFile({ workItemId: mine, fileId: hidden.fileId }, 1024),
		).rejects.toThrow(/File not found/);
		await data.checkWorkAction({
			type: "item.snooze",
			workItemId: mine!,
			until: null,
		});
		// A chat comment names the same author as the screen, so it stays editable.
		await data.commentOnWork({ workItemId: mine!, body: "From chat" });
		const { rows } = await engine.query(
			"SELECT author_id FROM work_item_comments",
		);
		expect(rows).toEqual([{ author_id: "shared-owner-id" }]);
		// Both ends of a dependency must be in reach, not only the item itself.
		await expect(
			data.checkWorkAction({
				type: "relation.add",
				workItemId: mine!,
				toWorkItemId: theirs!,
				kind: "blocks",
			}),
		).rejects.toThrow(/reachable/);
		await expect(
			data.checkWorkAction({ type: "project.archive", projectId: other }),
		).rejects.toThrow(/not linked/);
	});
});
