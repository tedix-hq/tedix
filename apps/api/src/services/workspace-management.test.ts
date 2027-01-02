import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import type { WorkspaceManagementRequest } from "@tedix/api-contract/schemas/workspace-management";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { auditDeliveryOutbox } from "@tedix/db/schema-pg/tables/access";
import { expect, it } from "vite-plus/test";
import { workspaceOutputFixture } from "../../test/workspace-output-fixture";
import { createWorkspaceTestCore } from "../../test/workspace-test-core";
import { manageWorkspace } from "./workspace-management";
// Loaded here so the first case does not spend its time limit on it.
import "../rpc/routers/os-workspaces";

const id = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const MINE = id(1);
const PLAN = id(2);
const TEAM = id(3);
const KAIS = id(4);
const PROJECT = id(5);

async function fixture() {
	const { db, engine, url } = await createWorkspaceTestCore("org-1");
	await engine.exec(`
		INSERT INTO organization_members (id, organization_id, user_id, email, role, status)
		VALUES ('m-robin','org-1','robin','robin@example.test','member','active'),
			('m-kai','org-1','kai','kai@example.test','member','active'),
			('m-ada','org-1','ada','ada@example.test','admin','active'),
			('m-vic','org-1','vic','vic@example.test','viewer','active'),
			('m-gone','org-1','gone','gone@example.test','member','deactivated');
		${signInIdentities({ robin: "robin", kai: "kai", ada: "ada", vic: "vic", gone: "gone" })}
		INSERT INTO os_workspaces (id, organization_id, name, visibility, owner_user_id, created_by_kind, created_by_id, created_at, updated_at)
		VALUES ('${MINE}','org-1','Mine','private','robin','user','robin','2026-11-01','2026-11-01'),
			('${PLAN}','org-1','Plan','private','robin','user','robin','2026-11-01','2026-11-01'),
			('${TEAM}','org-1','Team','org',NULL,'user','robin','2026-11-01','2026-11-01'),
			('${KAIS}','org-1','Kai only','private','kai','user','kai','2026-11-01','2026-11-01');
		INSERT INTO projects (id, org_id, key, name, created_at, updated_at)
		VALUES ('${PROJECT}','org-1','LAUNCH','Launch','2026-11-01','2026-11-01');
	`);
	workspaceOutputFixture(db);
	const env = {
		ENVIRONMENT: "test",
		API_URL: "https://api.tedix.test",
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
		// Deleting a workspace empties its stored files.
		SKILL_ARTIFACTS: {
			list: async () => ({ objects: [], truncated: false }),
		} as unknown as R2Bucket,
	} as CloudflareEnv;
	const manage = (
		action: WorkspaceManagementRequest["action"],
		{ userId = "robin", workspaceId = MINE } = {},
	) =>
		withCoreStore(env, () =>
			manageWorkspace(env, {
				organizationId: "org-1",
				workspaceId,
				userId,
				turnId: "turn-1",
				action,
			}),
		);
	const audited = async () =>
		(await db.select().from(auditDeliveryOutbox)).map(
			({ action, actorId, resourceId }) => ({ action, actorId, resourceId }),
		);
	return { manage, audited };
}

it("creates, renames, marks, archives and restores as the sender", async () => {
	const { manage, audited } = await fixture();
	const created = await manage({ method: "create", name: "Launch" });
	if (created.status !== "ok" || !("workspace" in created.value))
		throw new Error(JSON.stringify(created));
	const { id: workspaceId, visibility } = created.value.workspace;
	expect(visibility).toBe("private");
	expect(await audited()).toContainEqual({
		action: "os.workspace.created",
		actorId: "robin",
		resourceId: workspaceId,
	});
	expect(
		await manage({ method: "update", workspaceId, name: "Launch 2027" }),
	).toMatchObject({
		value: { workspace: { name: "Launch 2027", visibility: "private" } },
	});

	await manage({ method: "setFavorite", workspaceId, favorite: true });
	const favorites = async (userId: string, from: string) => {
		const list = await manage(
			{ method: "list" },
			{ userId, workspaceId: from },
		);
		if (list.status !== "ok" || !("workspaces" in list.value))
			throw new Error(JSON.stringify(list));
		return list.value.workspaces
			.filter((row) => row.favorite)
			.map((row) => row.id);
	};
	expect(await favorites("robin", MINE)).toEqual([workspaceId]);
	expect(await favorites("kai", KAIS)).toEqual([]);

	expect(await manage({ method: "archive", workspaceId })).toMatchObject({
		value: { workspace: { status: "archived" } },
	});
	expect(await manage({ method: "restore", workspaceId })).toMatchObject({
		value: { workspace: { status: "active" } },
	});
});

it("lets a member delete only their own private workspace", async () => {
	const { manage } = await fixture();
	// Others send from a chat that stays active while TEAM is archived.
	const ada = { userId: "ada", workspaceId: KAIS };
	const kai = { userId: "kai", workspaceId: KAIS };
	for (const workspaceId of [PLAN, TEAM])
		await manage({ method: "archive", workspaceId });

	// Robin created the shared workspace, which does not make it theirs.
	expect(await manage({ method: "delete", workspaceId: TEAM })).toMatchObject({
		status: "refused",
		message: expect.stringContaining("your own private workspaces"),
	});
	for (const other of [kai, ada])
		expect(
			await manage({ method: "delete", workspaceId: PLAN }, other),
		).toMatchObject({ status: "refused" });
	expect(await manage({ method: "delete", workspaceId: PLAN })).toMatchObject({
		value: { name: "Plan", deleted: true },
	});
	expect(await manage({ method: "get", workspaceId: PLAN })).toMatchObject({
		status: "refused",
	});
	expect(
		await manage({ method: "delete", workspaceId: TEAM }, ada),
	).toMatchObject({ value: { deleted: true } });
});

it("links and unlinks a project only for a role that can change Work", async () => {
	const { manage } = await fixture();
	const link = { workspaceId: TEAM, projectId: PROJECT };
	const ada = { userId: "ada", workspaceId: TEAM };
	const projects = () =>
		manage({ method: "listProjects", workspaceId: TEAM }, ada);
	expect(await manage({ method: "linkProject", ...link })).toMatchObject({
		status: "refused",
	});
	expect(await projects()).toMatchObject({ value: { projects: [] } });
	expect(await manage({ method: "linkProject", ...link }, ada)).toMatchObject({
		value: { linked: true },
	});
	expect(await projects()).toMatchObject({
		value: { projects: [{ id: PROJECT, name: "Launch" }] },
	});
	expect(await manage({ method: "unlinkProject", ...link })).toMatchObject({
		status: "refused",
	});
	expect(await manage({ method: "unlinkProject", ...link }, ada)).toMatchObject(
		{ value: { linked: false } },
	);
	expect(await projects()).toMatchObject({ value: { projects: [] } });
	expect(await manage({ method: "unlinkProject", ...link }, ada)).toMatchObject(
		{ status: "refused" },
	);
});

it("refuses what the sender could not do in Tedix OS", async () => {
	const { manage } = await fixture();
	const refused = { status: "refused" };
	// Another person's private workspace is neither named nor changed.
	expect(await manage({ method: "get", workspaceId: KAIS })).toMatchObject(
		refused,
	);
	expect(
		await manage({ method: "update", workspaceId: KAIS, name: "Taken" }),
	).toMatchObject(refused);
	expect(JSON.stringify(await manage({ method: "list" }))).not.toContain(
		"Kai only",
	);
	expect(
		await manage(
			{ method: "create", name: "Read only" },
			{ userId: "vic", workspaceId: TEAM },
		),
	).toMatchObject(refused);
	// The chat's own workspace stays open.
	expect(await manage({ method: "archive", workspaceId: MINE })).toMatchObject(
		refused,
	);
	await expect(
		manage({ method: "list" }, { userId: "gone", workspaceId: TEAM }),
	).rejects.toThrow("active person");
	await expect(
		manage({
			method: "update",
			workspaceId: PLAN,
			name: "P",
			...{ ownerUserId: "kai" },
		}),
	).rejects.toThrow();
});

it("makes a workspace private for the member who created it, and opens it again", async () => {
	const { manage } = await fixture();
	const toPrivate = {
		method: "update",
		workspaceId: TEAM,
		visibility: "private",
	} as const;
	// An admin who did not create it cannot hide it from everyone else.
	expect(
		await manage(toPrivate, { userId: "ada", workspaceId: TEAM }),
	).toMatchObject({ status: "refused" });
	expect(await manage(toPrivate, { workspaceId: TEAM })).toMatchObject({
		value: { workspace: { id: TEAM, visibility: "private" }, onlyYou: true },
	});
	expect(
		await manage(
			{ method: "get", workspaceId: TEAM },
			{ userId: "kai", workspaceId: KAIS },
		),
	).toMatchObject({ status: "refused" });
	expect(
		await manage({ method: "update", workspaceId: TEAM, visibility: "org" }),
	).toMatchObject({ value: { workspace: { visibility: "org" } } });
});

it("a chat others can open never names or creates a private workspace", async () => {
	const { manage } = await fixture();
	const shared = { workspaceId: TEAM };
	const list = await manage({ method: "list" }, shared);
	expect(list).toMatchObject({
		value: { workspaces: [{ id: TEAM, current: true }] },
	});
	expect(JSON.stringify(list)).not.toContain("favorite");
	for (const action of [
		{ method: "get", workspaceId: PLAN },
		{ method: "update", workspaceId: PLAN, name: "Seen" },
		{ method: "create", name: "Secret" },
	] as const)
		expect(await manage(action, shared)).toMatchObject({ status: "refused" });
});
