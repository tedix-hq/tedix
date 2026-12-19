import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { apps, appTools } from "@tedix/db/schema";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { kernelConversations } from "@tedix/db/schema/kernel-conversations";
import { kernelRuntimeRuns } from "@tedix/db/schema/kernel-runtime-runs";
import {
	skillEntries,
	skillRuns,
	skillSchedules,
} from "@tedix/db/schema/cognitive";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import {
	osWorkspaceProjects,
	osWorkspaceResources,
	osWorkspaces,
} from "@tedix/db/schema/os-workspaces";
import {
	osWorkspaceAccessEdges,
	osWorkspaceCollaborators,
	osWorkspaceEvents,
	osWorkspaceShareKeys,
	osWorkspaceShareLinks,
} from "@tedix/db/schema/os-collaborators";
import { projects } from "@tedix/db/schema/projects";
import { tedis } from "@tedix/db/schema/tedis";
import { userConfigs } from "@tedix/db/schema/user-configs";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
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

function createEnv() {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec("PRAGMA foreign_keys = OFF;");
	sqlite.exec(
		schemaDdl(
			tedis,
			osWorkspaces,
			osWorkspaceResources,
			osWorkspaceProjects,
			osWorkspaceCollaborators,
			osWorkspaceAccessEdges,
			osWorkspaceShareLinks,
			osWorkspaceShareKeys,
			osWorkspaceEvents,
			projects,
			skillEntries,
			apps,
			appTools,
			userConfigs,
			auditEvents,
			organizationMembers,
			skillRuns,
			skillSchedules,
			kernelRuntimeRuns,
			kernelConversations,
		),
	);
	workspaceOutputFixture(sqlite);
	sqlite.exec(`
		CREATE TABLE organizations (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL);
		INSERT INTO organizations (id, name)
		VALUES ('org-1', 'Fictional Org'), ('org-2', 'Other Org');
		INSERT INTO organization_members (id, organization_id, descope_user_id, email, role, status)
		VALUES ('m-robin','org-1','member-robin','robin@example.test','member','active');
		INSERT INTO tedis (id, organization_id, name, slug, display_name, status)
		VALUES ('${TEDI}', 'org-1', 'research', 'research', 'Research Tedi', 'active');
		INSERT INTO apps (id, organization_id, name, slug)
		VALUES ('app-reddit', 'org-1', 'Reddit', 'reddit'),
		       ('app-tedix', 'org-1', 'Tedix', 'tedix');
	`);
	sqlite
		.prepare(`
			INSERT INTO skill_entries (id, organization_id, title, tedi_id, content, files)
			VALUES ('${RESEARCH}', 'org-1', 'Daily research', '${TEDI}', ?, ?),
			       ('${WRITER}', 'org-1', 'Card writer', '${TEDI}', ?, NULL)
		`)
		.run(
			CAPABILITIES,
			JSON.stringify({ "scripts/workflow.ts": "export default {};" }),
			CAPABILITIES,
		);
	const env = {
		ENVIRONMENT: "test",
		API_URL: "https://api.tedix.test",
		DB: createD1Facade(sqlite),
	} as CloudflareEnv;
	return { env, sqlite };
}

function memberContext(env: CloudflareEnv, headers = new Headers()) {
	return {
		authType: "user",
		db: createDbClient(env.DB) as BaseContext["db"],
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
	const { env, sqlite } = createEnv();
	const client = createRouterClient(osWorkspacesContractRouter, {
		context: memberContext(env),
	});
	const { workspace } = await client.workspaces.create({
		name: "Research factory",
		visibility: "private",
	});
	return { client, env, sqlite, workspaceId: workspace.id };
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

	it("refuses a skill from outside the organization", async () => {
		const { client, sqlite, workspaceId } = await seed();
		sqlite.exec(`
			INSERT INTO skill_entries (id, organization_id, title, content)
			VALUES ('foreign', 'org-2', 'Foreign', '# Foreign');
		`);
		await expect(
			client.schedules.link({ workspaceId, skillId: "foreign" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("backfills factory lanes and Output writers: a dry run first, then once", async () => {
		const { client, sqlite, workspaceId } = await seed();
		sqlite
			.prepare(
				"INSERT INTO projects (id, org_id, key, name, metadata, created_at, updated_at) VALUES ('p-1', 'org-1', 'RES', 'Research', ?, '2026-10-01', '2026-10-01')",
			)
			.run(
				JSON.stringify({
					factory: { slug: "research", skillId: RESEARCH, workspaceId },
				}),
			);
		sqlite
			.prepare(
				"INSERT INTO workspace_output_index (id, organization_id, workspace_id, output_id, revision, revision_id, output_kind, title, status, output_created_by_kind, output_created_by_id, output_created_at, revision_created_by_kind, revision_created_by_id, revision_created_at, updated_at, skill_id) VALUES ('out-1:1', 'org-1', ?, 'out-1', 1, 'rev-1', 'sheet', 'Cards', 'active', 'user', 'u', '2026-10-01', 'tedi', 't', '2026-10-01', '2026-10-01', ?)",
			)
			.run(workspaceId, WRITER);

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
		const { env, sqlite, workspaceId } = await seed();
		const runId = "20000000-0000-4000-8000-000000000001";
		const homeRunId = "20000000-0000-4000-8000-000000000002";
		sqlite.exec(`
			INSERT INTO kernel_conversations (id, organization_id, conversation_id, workspace_id, last_message_at, created_at, updated_at)
			VALUES ('org-1:home:os:ws', 'org-1', 'home:os:ws', '${workspaceId}', '2026-10-25', '2026-10-25', '2026-10-25'),
				('org-1:home:main', 'org-1', 'home:main', '${workspaceId}', '2026-10-25', '2026-10-25', '2026-10-25');
			INSERT INTO kernel_runtime_runs (id, organization_id, conversation_id, created_at, updated_at)
			VALUES ('${runId}', 'org-1', 'home:os:ws', '2026-10-25', '2026-10-25'),
				('${homeRunId}', 'org-1', 'home:main', '2026-10-25', '2026-10-25');
		`);
		const trusted = (id: string) =>
			new Headers({ "X-Service-Binding": "true", "X-Tedix-Kernel-Run-Id": id });
		const workspaceChat = memberContext(env, trusted(runId));
		expect((await callerTurnWorkspace(workspaceChat))?.id).toBe(workspaceId);
		// A Home chat that saved a document to the Workspace stays in Home.
		expect(
			await callerTurnWorkspace(memberContext(env, trusted(homeRunId))),
		).toBeNull();
		expect(
			await callerTurnWorkspace(
				memberContext(env, new Headers({ "X-Tedix-Kernel-Run-Id": runId })),
			),
		).toBeNull();
		sqlite
			.prepare(
				"UPDATE os_workspaces SET owner_user_id = 'someone-else' WHERE id = ?",
			)
			.run(workspaceId);
		expect(await callerTurnWorkspace(workspaceChat)).toBeNull();

		const failure = new Error("D1_ERROR: database unavailable");
		const visibility = vi
			.spyOn(workspaceVisibility, "assertOsWorkspaceVisible")
			.mockRejectedValueOnce(failure);
		onTestFinished(() => visibility.mockRestore());
		await expect(callerTurnWorkspace(workspaceChat)).rejects.toBe(failure);
	});
});
