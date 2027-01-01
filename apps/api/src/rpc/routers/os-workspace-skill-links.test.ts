import { osWorkspaceResources } from "@tedix/db/schema-pg/tables/workspaces";
import { createRouterClient } from "@orpc/server";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import {
	createWorkspaceTestCore,
	workspaceTestRequest,
} from "../../../test/workspace-test-core";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import * as workspaceVisibility from "../../services/os-workspace-visibility";
import type { BaseContext } from "../orpc";
import { osWorkspacesContractRouter } from "./os-workspaces";
import { callerTurnWorkspace } from "./workspace-request-context";

const TEDI = "10000000-0000-4000-8000-0000000000aa";
const RESEARCH = "skill-research";
const WRITER = "skill-writer";
const CAPABILITIES = `---
capabilities:
  mcp:
    reddit: [search_posts]
    tedix: [list_os_outputs]
---`;

async function createEnv() {
	const { db, engine, url } = await createWorkspaceTestCore("org-1", "org-2");
	workspaceOutputFixture(db);
	await engine.exec(`
		INSERT INTO organization_members (id, organization_id, user_id, email, role, status)
		VALUES ('m-robin','org-1','member-robin','robin@example.test','member','active');
		INSERT INTO tedis (id, organization_id, name, slug, display_name, status)
		VALUES ('${TEDI}', 'org-1', 'research', 'research', 'Research Tedi', 'active');
		INSERT INTO apps (id, organization_id, name, slug)
		VALUES ('app-reddit', 'org-1', 'Reddit', 'reddit'),
		       ('app-tedix', 'org-1', 'Tedix', 'tedix');
	`);
	await engine.query(
		`
			INSERT INTO skill_entries (id, organization_id, title, tedi_id, content, files)
			VALUES ('${RESEARCH}', 'org-1', 'Daily research', '${TEDI}', $1, $2),
			       ('${WRITER}', 'org-1', 'Card writer', '${TEDI}', $1, NULL)
		`,
		[
			CAPABILITIES,
			JSON.stringify({ "scripts/workflow.ts": "export default {};" }),
		],
	);
	const env = {
		ENVIRONMENT: "test",
		API_URL: "https://api.tedix.test",
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
	} as CloudflareEnv;
	return { env, db, engine };
}

function memberContext(
	{ env, db }: Awaited<ReturnType<typeof createEnv>>,
	headers = new Headers(),
) {
	return {
		authType: "user",
		db,
		env,
		headers,
		organizationId: "org-1",
		url: new URL("https://api.tedix.test/rpc/os-workspaces"),
		user: {
			aud: "test",
			dct: "tenant-1",
			exp: 2,
			iat: 1,
			iss: "https://auth.tedix.test",
			permissions: ["os:read", "os:author", "os:admin"],
			roles: [],
			sub: "member-robin",
		},
	} as BaseContext;
}

async function seed() {
	const fixture = await createEnv();
	const client = createRouterClient(osWorkspacesContractRouter, {
		context: memberContext(fixture),
		interceptors: [workspaceTestRequest],
	});
	const { workspace } = await client.workspaces.create({
		name: "Research factory",
		visibility: "private",
	});
	return { client, ...fixture, workspaceId: workspace.id };
}

describe("Workspace skill links", () => {
	it("links a skill once, lists it with its tedi, unlinks it and restores the same link", async () => {
		const { client, workspaceId } = await seed();
		const input = { workspaceId, skillId: RESEARCH };
		const { resourceId } = await client.schedules.link(input);
		expect(await client.schedules.link(input)).toEqual({
			resourceId,
			created: false,
		});

		const { items } = await client.schedules.list({ workspaceId });
		expect(items).toMatchObject([
			{ resourceId, skillId: RESEARCH, tediName: "Research Tedi" },
		]);

		await client.schedules.unlink(input);
		expect((await client.schedules.list({ workspaceId })).items).toEqual([]);
		expect(await client.schedules.link(input)).toEqual({
			resourceId,
			created: true,
		});
	});

	it("stays private with the owner's personal tedi, and unlinking takes back added access", async () => {
		const { client, engine, workspaceId } = await seed();
		const input = { workspaceId, skillId: RESEARCH };
		const listed = async () => (await client.workspaces.list({})).items[0];
		const added = async () =>
			(
				await engine.query(
					"SELECT target_user_id FROM os_workspace_access_edges WHERE workspace_id = $1",
					[workspaceId],
				)
			).rows.length;

		// An organization tedi can be reached by others, so the label says so.
		await client.schedules.link(input);
		expect(await listed()).toMatchObject({ sharedWithOthers: true });
		await client.schedules.unlink(input);
		expect(await added()).toBe(0);
		expect((await listed())?.sharedWithOthers).toBeUndefined();

		await engine.exec(
			`UPDATE tedis SET scope = 'personal', owner_user_id = 'member-robin' WHERE id = '${TEDI}'`,
		);
		await client.schedules.link(input);
		expect(await added()).toBe(1);
		expect((await listed())?.sharedWithOthers).toBeUndefined();
	});

	it("lists a linked skill that sorts after 200 other resource names", async () => {
		const { client, db, workspaceId } = await seed();
		await client.schedules.link({ workspaceId, skillId: RESEARCH });
		const now = new Date().toISOString();
		await db.insert(osWorkspaceResources).values(
			Array.from({ length: 200 }, (_, i) => ({
				id: crypto.randomUUID(),
				organizationId: "org-1",
				workspaceId,
				providerId: "tedix",
				connectionScope: "tenant" as const,
				resourceType: "file",
				providerResourceId: `file-${i}`,
				name: `0 File ${i}`,
				createdByKind: "user" as const,
				createdById: "user-1",
				createdAt: now,
				updatedAt: now,
			})),
		);

		const { items } = await client.schedules.list({ workspaceId });
		expect(items).toMatchObject([{ skillId: RESEARCH }]);
	});

	it("refuses a skill from outside the organization", async () => {
		const { client, engine, workspaceId } = await seed();
		await engine.exec(`
			INSERT INTO skill_entries (id, organization_id, title, content)
			VALUES ('foreign', 'org-2', 'Foreign', '# Foreign');
		`);
		await expect(
			client.schedules.link({ workspaceId, skillId: "foreign" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("backfills factory lanes and Output writers: a dry run first, then once", async () => {
		const { client, engine, workspaceId } = await seed();
		await engine.query(
			"INSERT INTO projects (id, org_id, key, name, metadata, created_at, updated_at) VALUES ('p-1', 'org-1', 'RES', 'Research', $1, '2026-10-01', '2026-10-01')",
			[
				JSON.stringify({
					factory: { slug: "research", skillId: RESEARCH, workspaceId },
				}),
			],
		);
		await engine.query(
			"INSERT INTO workspace_output_index (id, organization_id, workspace_id, output_id, revision, revision_id, output_kind, title, status, output_created_by_kind, output_created_by_id, output_created_at, revision_created_by_kind, revision_created_by_id, revision_created_at, updated_at, skill_id) VALUES ('out-1:1', 'org-1', $1, 'out-1', 1, 'rev-1', 'sheet', 'Cards', 'active', 'user', 'u', '2026-10-01', 'tedi', 't', '2026-10-01', '2026-10-01', $2)",
			[workspaceId, WRITER],
		);

		const dry = await client.schedules.linkFactorySkills({ workspaceId });
		expect(dry.items).toMatchObject([
			{ skillId: RESEARCH, reason: "factory_project", status: "would_link" },
			{ skillId: WRITER, reason: "wrote_outputs", status: "would_link" },
		]);
		expect((await client.schedules.list({ workspaceId })).items).toEqual([]);

		const apply = { workspaceId, dryRun: false };
		// Both skills run on one tedi and use one non-platform app.
		expect(await client.schedules.linkFactorySkills(apply)).toMatchObject({
			linkedTedis: 1,
			linkedConnections: 1,
		});
		expect(await client.schedules.linkFactorySkills(apply)).toMatchObject({
			items: [{ status: "already_linked" }, { status: "already_linked" }],
			linkedTedis: 0,
			linkedConnections: 0,
		});
		const { items } = await client.schedules.list({ workspaceId });
		expect(
			items.map(({ skillId, hasWorkflow }) => [skillId, hasWorkflow]).sort(),
		).toEqual([
			[RESEARCH, true],
			[WRITER, false],
		]);
	});
});

describe("Caller workspace", () => {
	it("uses only a trusted workspace chat and enforces workspace visibility", async () => {
		const fixture = await seed();
		const { env, engine, workspaceId } = fixture;
		const runId = "20000000-0000-4000-8000-000000000001";
		const homeRunId = "20000000-0000-4000-8000-000000000002";
		await engine.exec(`
			INSERT INTO kernel_conversations (id, organization_id, conversation_id, workspace_id, last_message_at, created_at, updated_at)
			VALUES ('org-1:home:os:ws', 'org-1', 'home:os:ws', '${workspaceId}', '2026-10-25', '2026-10-25', '2026-10-25'),
				('org-1:home:main', 'org-1', 'home:main', '${workspaceId}', '2026-10-25', '2026-10-25', '2026-10-25');
			INSERT INTO kernel_runtime_runs (id, organization_id, conversation_id, created_at, updated_at)
			VALUES ('${runId}', 'org-1', 'home:os:ws', '2026-10-25', '2026-10-25'),
				('${homeRunId}', 'org-1', 'home:main', '2026-10-25', '2026-10-25');
		`);
		const trusted = (id: string) =>
			new Headers({ "X-Service-Binding": "true", "X-Tedix-Kernel-Run-Id": id });
		const caller = (headers: Headers) =>
			withCoreStore(env, () =>
				callerTurnWorkspace(memberContext(fixture, headers)),
			);
		expect((await caller(trusted(runId)))?.id).toBe(workspaceId);
		// A Home chat that saved a document to the Workspace stays in Home.
		expect(await caller(trusted(homeRunId))).toBeNull();
		expect(
			await caller(new Headers({ "X-Tedix-Kernel-Run-Id": runId })),
		).toBeNull();
		await engine.query(
			"UPDATE os_workspaces SET owner_user_id = 'someone-else' WHERE id = $1",
			[workspaceId],
		);
		expect(await caller(trusted(runId))).toBeNull();

		const failure = new Error("Core database unavailable");
		const visibility = vi
			.spyOn(workspaceVisibility, "assertOsWorkspaceVisible")
			.mockRejectedValueOnce(failure);
		onTestFinished(() => visibility.mockRestore());
		await expect(caller(trusted(runId))).rejects.toBe(failure);
	});
});
