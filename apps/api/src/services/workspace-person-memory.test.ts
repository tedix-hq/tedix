import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import { installOrganizationLogFixture } from "../../test/organization-log-fixture";
import type { BaseContext } from "../rpc/orpc";
import { recordChatPlacementLesson } from "./chat-placement-memory";
import { readWorkspacePersonMemory } from "./workspace-person-memory";

async function memoryDb(organizationId: string) {
	const fixture = await migratedCoreFixture();
	await seedCoreOrganizations(fixture.db, organizationId);
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: fixture.url,
	} as CloudflareEnv;
	const read = (input: {
		userId: string;
		workspaceId: string;
		query?: string;
	}) =>
		withCoreStore(env, () =>
			readWorkspacePersonMemory(env, { organizationId, ...input }),
		);
	return { ...fixture, env, read };
}

it("reads a person's own memory only in a workspace nobody else can open", async () => {
	const { engine, read: readAs } = await memoryDb("org-1");
	await engine.exec(`
		INSERT INTO organization_members (id, organization_id, user_id, email, role, status)
		VALUES ('m-robin', 'org-1', 'canonical-robin', 'robin@example.test', 'member', 'active');
		${signInIdentities({ "canonical-robin": "robin" })}
		INSERT INTO tedis (id, organization_id, name, slug, status, scope, owner_user_id)
		VALUES ('tedi-robin', 'org-1', 'robin', 'robin', 'active', 'personal', 'canonical-robin'),
			('tedi-sam', 'org-1', 'sam', 'sam', 'active', 'personal', 'sam');
		INSERT INTO memory_facts (id, organization_id, tedi_id, content, fact_type, visibility, priority)
		VALUES ('f-own', 'org-1', 'tedi-robin', 'Robin prefers short weekly summaries.', 'preference', 'private', 'core'),
			('f-other', 'org-1', 'tedi-sam', 'Sam keeps notes on hiring.', 'preference', 'private', 'core');
		INSERT INTO os_workspaces (id, organization_id, name, visibility, owner_user_id, created_by_kind, created_by_id, created_at, updated_at)
		VALUES ('ws-own', 'org-1', 'Mine', 'private', 'robin', 'user', 'robin', '2026-11-01', '2026-11-01'),
			('ws-shared', 'org-1', 'Team', 'org', 'robin', 'user', 'robin', '2026-11-01', '2026-11-01'),
			('ws-sam', 'org-1', 'Sam', 'private', 'sam', 'user', 'sam', '2026-11-01', '2026-11-01'),
			('ws-added', 'org-1', 'Added', 'private', 'robin', 'user', 'robin', '2026-11-01', '2026-11-01');
		INSERT INTO os_workspace_access_edges (id, organization_id, workspace_id, target_user_id, kind, edge_key, sharer_user_id, role, created_at)
		VALUES ('e1', 'org-1', 'ws-added', 'sam', 'user', 'direct', 'robin', 'use', '2026-11-01');
	`);
	const read = (workspaceId: string) =>
		readAs({ workspaceId, userId: "robin" });

	expect(await read("ws-own")).toEqual({
		status: "memory",
		records: [
			expect.objectContaining({
				id: "f-own",
				content: "Robin prefers short weekly summaries.",
			}),
		],
	});
	// Shared with the organization, someone else's, or with another person added.
	for (const workspaceId of ["ws-shared", "ws-sam", "ws-added"])
		expect(await read(workspaceId)).toMatchObject({ status: "refused" });
});

it("warns once with sanitized exception metadata when the memory read fails", async () => {
	const { engine, read } = await memoryDb("org-1");
	await engine.exec(
		"ALTER TABLE os_workspaces RENAME TO os_workspaces_unavailable",
	);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	onTestFinished(() => warn.mockRestore());

	expect(await read({ workspaceId: "ws-own", userId: "robin" })).toEqual({
		status: "refused",
		message: "Personal memory could not be read. Try again.",
	});
	expect(warn.mock.calls).toEqual([
		[
			{
				component: "workspace_person_memory",
				exception: {
					type: "DrizzleQueryError",
					cause: { type: "PostgresError", sqlState: "42P01" },
				},
			},
		],
	]);
});

it("recalls identical placement corrections separately for each person", async () => {
	const organizationId = "00000000-0000-4000-8000-000000000503";
	const { db, engine, env, read: readAs } = await memoryDb(organizationId);
	installOrganizationLogFixture();
	await engine.exec(`
		INSERT INTO organization_members (id, organization_id, user_id, email, role, status)
		VALUES ('m-robin', '${organizationId}', 'robin', 'robin@example.test', 'member', 'active'),
			('m-sam', '${organizationId}', 'sam', 'sam@example.test', 'member', 'active');
		INSERT INTO tedis (id, organization_id, name, slug, status, scope, owner_user_id)
		VALUES ('tedi-robin', '${organizationId}', 'Robin', 'robin', 'active', 'personal', 'robin'),
			('tedi-sam', '${organizationId}', 'Sam', 'sam', 'active', 'personal', 'sam');
		INSERT INTO os_workspaces (id, organization_id, name, visibility, owner_user_id, created_by_kind, created_by_id, created_at, updated_at)
		VALUES ('ws-robin', '${organizationId}', 'Robin', 'private', 'robin', 'user', 'robin', '2026-11-01', '2026-11-01'),
			('ws-sam', '${organizationId}', 'Sam', 'private', 'sam', 'user', 'sam', '2026-11-01', '2026-11-01');
	`);
	const context = { db, headers: new Headers(), env } as BaseContext;
	const decline = (userId: string) =>
		withCoreStore(env, () =>
			recordChatPlacementLesson(context, {
				organizationId,
				userId,
				outcome: "declined",
				fromName: "Intake",
				toName: "Engineering",
				reason: "This looks like a runner rollout.",
			}),
		);
	const read = (userId: string) =>
		readAs({
			userId,
			workspaceId: `ws-${userId}`,
			query: "workspace placement",
		});

	expect(await decline("robin")).toBe(true);
	const robin = await read("robin");
	expect(robin).toMatchObject({
		status: "memory",
		records: [{ content: expect.stringContaining("I declined a proposal") }],
	});

	expect(await decline("sam")).toBe(true);
	const sam = await read("sam");
	expect(sam).toMatchObject({
		status: "memory",
		records: [{ content: expect.stringContaining("I declined a proposal") }],
	});
	if (robin.status !== "memory" || sam.status !== "memory")
		throw new Error("Missing placement memory");
	expect(sam.records[0]?.id).not.toBe(robin.records[0]?.id);

	expect(await decline("sam")).toBe(true);
	expect(await read("sam")).toMatchObject({
		status: "memory",
		records: [{ id: sam.records[0]?.id }],
	});
});
