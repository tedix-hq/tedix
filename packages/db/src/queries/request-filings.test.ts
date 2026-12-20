import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { createMigratedPostgres } from "../test/test-postgres";
import { projects } from "../schema/projects";
import { osWorkspaces, osWorkspaceProjects } from "../schema/os-workspaces";
import { workspaceOutputIndex } from "../schema/workspace-feed";
import { recordAgentSessionRequests } from "./agent-session-requests";
import { getAgentSessionRequest } from "./agent-session-turn-reads";
import {
	emptyAutoCreatedProjects,
	emptyAutoCreatedWorkspaces,
} from "./request-filings/cleanup";
import {
	listRequestFilings,
	listSharedFilingExamples,
} from "./request-filings/events";
import { recordRequestFiling } from "./request-filings/record";
const owner = { organizationId: "org-example", userId: "user-ada" };
const now = "2026-10-10T10:00:00.000Z";
async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.query(
		"INSERT INTO organizations (id,name,slug) VALUES ($1,'Example','example'), ('org-other','Other','other'), ('other-org','Output partner','output-partner')",
		[owner.organizationId],
	);
	await engine.query(
		"INSERT INTO users (id,email) VALUES ($1,'ada@example.test'), ('user-grace','grace@example.test')",
		[owner.userId],
	);
	await engine.exec(
		"INSERT INTO projects (id,org_id,key,name,created_at) VALUES ('foreign-project','org-other','OTHER','Other project','2026-10-10')",
	);
	const [row] = await recordAgentSessionRequests(db, {
		...owner,
		harness: "codex",
		sessionKey: "session-example",
		repository: "example/app",
		sourceKey: "prompt-example",
		sourceAt: now,
		now,
		requests: [{ kind: "request", text: "Improve installation guides" }],
	});
	const project = {
		id: "project-docs",
		orgId: owner.organizationId,
		key: "AUTO-DOCS",
		name: "Installation guides",
		metadata: { autoCreated: true },
		createdAt: now,
	};
	await db.insert(coreTable(db, projects)).values(project);
	return { db, row: row!, project };
}
async function seedFilingWorkspace(
	db: Awaited<ReturnType<typeof fixture>>["db"],
	project: Awaited<ReturnType<typeof fixture>>["project"],
) {
	const workspaceId = "workspace-docs";
	await db.insert(coreTable(db, osWorkspaces)).values({
		id: workspaceId,
		organizationId: owner.organizationId,
		name: project.name,
		visibility: "private",
		ownerUserId: owner.userId,
		createdByKind: "service",
		createdById: "request-auto-filer",
		createdAt: now,
		updatedAt: now,
	});
	await db.insert(coreTable(db, osWorkspaceProjects)).values({
		id: "workspace-project-docs",
		organizationId: owner.organizationId,
		workspaceId,
		projectId: project.id,
		createdByKind: "service",
		createdById: "request-auto-filer",
		createdAt: now,
		updatedAt: now,
	});
	return workspaceId;
}

describe("request filing atomic audit", () => {
	it("records reversible attribution and rejects a stale classification after correction", async () => {
		const { db, row, project } = await fixture();
		const filed = await recordRequestFiling(db, {
			...owner,
			row,
			projectId: project.id,
			by: "auto",
			confidence: 0.9,
			reason: "Installation brief fits",
			now,
		});
		expect(filed?.row.projectId).toBe(project.id);
		expect(filed?.row.status).toBe("open");
		const corrected = await recordRequestFiling(db, {
			...owner,
			row: filed!.row,
			projectId: null,
			by: "correction",
			confidence: 1,
			reason: "Wrong project",
			now: "2026-10-10T10:01:00.000Z",
		});
		expect(corrected?.event.metadata?.previousProjectId).toBe(project.id);
		expect(
			await recordRequestFiling(db, {
				...owner,
				row: filed!.row,
				projectId: project.id,
				by: "auto",
				confidence: 1,
				reason: "Stale pick",
				now,
			}),
		).toBeNull();
		expect(
			(await getAgentSessionRequest(db, { ...owner, id: row.id }))?.projectId,
		).toBeNull();
		expect(
			(await listRequestFilings(db, owner)).map((event) => event.id),
		).toEqual([corrected?.event.id, filed?.event.id]);
	});
	it("rejects foreign owners, tenants and destinations without writing audit events", async () => {
		const { db, row, project } = await fixture();
		for (const override of [
			{ userId: "user-grace" },
			{ organizationId: "org-other" },
			{ projectId: "foreign-project" },
		]) {
			expect(
				await recordRequestFiling(db, {
					...owner,
					row,
					projectId: project.id,
					by: "auto",
					confidence: 1,
					reason: "fit",
					now,
					...override,
				}),
			).toBeNull();
		}
		expect(await listRequestFilings(db, owner)).toEqual([]);
	});
});

it("shares only explicitly chosen correction examples inside the same organization", async () => {
	const { db, row, project } = await fixture();
	const result = await recordRequestFiling(db, {
		...owner,
		row,
		projectId: project.id,
		by: "correction",
		confidence: 1,
		reason: "Correct project",
		now,
		learningOwnerId: "identity-ada",
		shareCorrection: true,
	});
	expect(result?.event.scopeKind).toBe("project");
	expect(result?.event.scopeId).toBe(project.id);
	expect(await listSharedFilingExamples(db, owner.organizationId)).toHaveLength(
		1,
	);
	expect(await listSharedFilingExamples(db, "org-other")).toEqual([]);
	expect(
		await listRequestFilings(db, { ...owner, userId: "user-grace" }),
	).toEqual([]);
	expect(
		await listRequestFilings(db, { ...owner, organizationId: "org-other" }),
	).toEqual([]);
	expect(await listRequestFilings(db, owner)).toHaveLength(1);
});
it("lists empty auto-created containers only after 14 days and preserves populated ones", async () => {
	const { db, row, project } = await fixture();
	expect(
		await emptyAutoCreatedProjects(
			db,
			owner.organizationId,
			"2026-10-23T10:00:00.000Z",
		),
	).toEqual([]);
	expect(
		await emptyAutoCreatedProjects(
			db,
			owner.organizationId,
			"2026-10-24T10:00:00.000Z",
		),
	).toEqual([{ id: project.id, name: project.name }]);
	const workspaceId = await seedFilingWorkspace(db, project);
	expect(
		await emptyAutoCreatedWorkspaces(db, owner, "2026-10-24T10:00:00.000Z"),
	).toEqual([{ id: workspaceId, name: project.name }]);
	await recordRequestFiling(db, {
		...owner,
		row,
		projectId: project.id,
		by: "auto",
		confidence: 0.9,
		reason: "Fits",
		now,
	});
	expect(
		await emptyAutoCreatedProjects(
			db,
			owner.organizationId,
			"2026-10-24T10:00:00.000Z",
		),
	).toEqual([]);
	expect(
		await emptyAutoCreatedWorkspaces(db, owner, "2026-10-24T10:00:00.000Z"),
	).toEqual([]);
});

it.each([
	[1, "active"],
	[1, "archived"],
	[0, "active"],
] as const)(
	"preserves containers with indexed output current=%s status=%s",
	async (isCurrent, status) => {
		const { db, project } = await fixture();
		const workspaceId = await seedFilingWorkspace(db, project);
		const output = {
			id: "output:1",
			organizationId: "other-org",
			workspaceId,
			outputId: "output",
			revision: 1,
			revisionId: "revision",
			isCurrent,
			status,
			outputKind: "document" as const,
			title: "Plan",
			outputCreatedByKind: "user" as const,
			outputCreatedById: "ada",
			outputCreatedAt: now,
			revisionCreatedByKind: "user" as const,
			revisionCreatedById: "ada",
			revisionCreatedAt: now,
			updatedAt: now,
		};
		await db.insert(coreTable(db, workspaceOutputIndex)).values(output);
		expect(
			await emptyAutoCreatedWorkspaces(db, owner, "2026-10-24T10:00:00.000Z"),
		).toEqual([{ id: workspaceId, name: project.name }]);
		await db.insert(coreTable(db, workspaceOutputIndex)).values({
			...output,
			id: "own:1",
			outputId: "own",
			organizationId: owner.organizationId,
		});
		expect(
			await emptyAutoCreatedWorkspaces(db, owner, "2026-10-24T10:00:00.000Z"),
		).toEqual([]);
	},
);
