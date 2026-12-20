import { workspaceOutputFixture } from "../../test/workspace-output-fixture";
import { createWorkspaceTestCore } from "../../test/workspace-test-core";
import { coreTable } from "@tedix/db/core-store/client";
import { listOsWorkspaces } from "@tedix/db/queries/os-workspaces/workspaces";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { describe, expect, it } from "vite-plus/test";
import { ensureDefaultOsWorkspace } from "./os-default-workspace";

async function fixture() {
	const { db } = await createWorkspaceTestCore("org-1");
	workspaceOutputFixture(db, { uninitialized: true });
	return db;
}

async function addMember(
	db: Awaited<ReturnType<typeof fixture>>,
	descopeUserId: string,
	name: string,
) {
	await db.insert(coreTable(db, organizationMembers)).values({
		id: `member-${descopeUserId}`,
		organizationId: "org-1",
		descopeUserId,
		email: `${descopeUserId}@example.test`,
		name,
	});
}

const member = {
	organizationId: "org-1",
	ownerUserId: "user-1",
	createdByKind: "user" as const,
	createdById: "user-1",
};
const EVERYONE = { userIds: ["user-1", "user-2"] };

describe("default chat workspace", () => {
	it("gives a member one private space named after them, reused for every later chat", async () => {
		const db = await fixture();
		await addMember(db, "user-1", "Robin Lee");
		const first = await ensureDefaultOsWorkspace(db, member);
		const second = await ensureDefaultOsWorkspace(db, member);
		const third = await ensureDefaultOsWorkspace(db, member);
		expect(first).toMatchObject({
			name: "Robin",
			visibility: "private",
			ownerUserId: "user-1",
		});
		expect(second?.id).toBe(first?.id);
		expect(third?.id).toBe(first?.id);
		expect(await listOsWorkspaces(db, "org-1", EVERYONE)).toHaveLength(1);
	});

	it("gives a second member with the same first name their own private space", async () => {
		const db = await fixture();
		await addMember(db, "user-1", "Robin Lee");
		await addMember(db, "user-2", "Robin Park");
		const first = await ensureDefaultOsWorkspace(db, member);
		const second = await ensureDefaultOsWorkspace(db, {
			...member,
			ownerUserId: "user-2",
			createdById: "user-2",
		});
		expect(second?.id).not.toBe(first?.id);
		expect(second).toMatchObject({
			visibility: "private",
			ownerUserId: "user-2",
		});
		expect(second?.name).toMatch(/^Robin · [0-9a-f]{8}$/);
	});
});
