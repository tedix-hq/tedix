import { organizationMembers, organizations } from "../schema-pg/tables/access";
import { skillEntries, skillSchedules } from "../schema-pg/tables/skills";
import { tedis } from "../schema-pg/tables/tedis";
import { workItems } from "../schema-pg/tables/work";
import { createMigratedPostgres } from "../test/test-postgres";
import { eq } from "drizzle-orm";
import { onTestFinished, describe, expect, it } from "vite-plus/test";

import { countActiveBuilderSeats } from "./member-seats";
import { getMemberById } from "./member-reads";
import {
	countActiveOrganizationOwners,
	leaveOrganizationMembership,
	removeMember,
	updateMemberRole,
} from "./organization-members";
import {
	createOsShareLink,
	createOsShareSession,
	getOsShareLinkByTokenHash,
	getScopedOsShareLink,
} from "./os-shares";
import { getLiveOsShareSession } from "./os-share-guests";
import {
	createOsWorkspaceShareLink,
	getActiveOsWorkspaceShareLinkByKeyHash,
} from "./os-collaborators/share-links";
import { listWorkInteractionInbox } from "./work-items/interaction-inbox";

const ORG = "org-roles";

async function setup() {
	const { db, close } = await createMigratedPostgres();
	onTestFinished(close);
	await db.insert(organizations).values([
		{ id: ORG, name: "Role test", slug: "role-test" },
		{ id: "other-org", name: "Other organization", slug: "other-organization" },
	]);
	await db.insert(organizationMembers).values(
		["first", "second"].map((id) => ({
			id,
			organizationId: ORG,
			userId: id,
			email: `${id}@example.com`,
			role: "owner" as const,
			status: "active" as const,
		})),
	);
	return db;
}

it("counts active human builders in the selected organization", async () => {
	const db = await setup();
	const memberships = [
		{ id: "admin", role: "admin" },
		{ id: "member", role: "member" },
		{ id: "viewer", role: "viewer" },
		{ id: "invited", role: "admin", status: "invited" },
		{ id: "deactivated", role: "admin", status: "deactivated" },
		{ id: "agent", role: "member", kind: "external_agent" },
		{ id: "other-owner", role: "owner", organizationId: "other-org" },
	] as const;
	await db.insert(organizationMembers).values(
		memberships.map((membership) => ({
			organizationId: ORG,
			email: `${membership.id}@example.com`,
			userId: membership.id,
			...membership,
		})),
	);

	expect(await countActiveBuilderSeats(db, ORG)).toBe(4);
});

describe("updateMemberRole", () => {
	it("refuses exactly one concurrent demotion of the last two owners", async () => {
		const db = await setup();
		const results = await Promise.all([
			updateMemberRole(db, ORG, "second", "admin"),
			updateMemberRole(db, ORG, "first", "admin"),
		]);

		expect(results.filter((result) => result === undefined)).toHaveLength(1);
		expect(results.filter((result) => result?.role === "admin")).toHaveLength(
			1,
		);
	});

	it("does not count inactive or foreign owners and preserves ordinary role changes", async () => {
		const db = await setup();
		await db
			.update(organizationMembers)
			.set({ status: "deactivated" })
			.where(eq(organizationMembers.id, "second"));
		await db.insert(organizationMembers).values({
			id: "foreign-owner",
			organizationId: "other-org",
			userId: "foreign-owner",
			email: "foreign@example.com",
			role: "owner",
			status: "active",
		});

		expect(await updateMemberRole(db, ORG, "first", "viewer")).toBeUndefined();
		expect((await getMemberById(db, "first"))?.role).toBe("owner");
		expect(
			await updateMemberRole(db, ORG, "foreign-owner", "admin"),
		).toBeUndefined();
		expect((await getMemberById(db, "foreign-owner"))?.role).toBe("owner");
		expect((await updateMemberRole(db, ORG, "first", "owner"))?.role).toBe(
			"owner",
		);
		await db.insert(organizationMembers).values({
			id: "member",
			organizationId: ORG,
			userId: "member",
			email: "member@example.com",
			role: "member",
		});
		expect((await updateMemberRole(db, ORG, "member", "admin"))?.role).toBe(
			"admin",
		);
		expect((await updateMemberRole(db, ORG, "member", "owner"))?.role).toBe(
			"owner",
		);
	});
});

describe("leaving an organization", () => {
	it("keeps what a removed member left, stops access and schedules, and asks an active owner to review the open task", async () => {
		const db = await setup();
		const userId = "member";
		const now = new Date().toISOString();
		await db.insert(organizationMembers).values(
			[ORG, "other-org"].map((organizationId) => ({
				id: `${organizationId}-member`,
				organizationId,
				userId,
				email: "member@example.test",
				role: "member" as const,
				status: "active" as const,
			})),
		);
		for (const organizationId of [ORG, "other-org"]) {
			await createOsShareLink(db, {
				id: `${organizationId}-link`,
				organizationId,
				resourceType: "output",
				resourceId: "file",
				tokenHash: `token-${organizationId}`,
				createdByKind: "user",
				createdById: userId,
				createdAt: now,
			});
		}
		const shareLinkId = `${ORG}-link`;
		expect(
			await createOsShareSession(db, {
				id: "guest",
				linkId: shareLinkId,
				sessionTokenHash: "session-token",
				createdAt: now,
				lastSeenAt: now,
				expiresAt: new Date(Date.now() + 60_000).toISOString(),
				now,
				expectedEffectiveRole: "viewer",
			}),
		).toBeDefined();
		const space = { workspaceId: "workspace", keyHash: "key" };
		await createOsWorkspaceShareLink(db, {
			...space,
			id: "workspace-link",
			organizationId: ORG,
			creatorUserId: userId,
			role: "use",
			label: null,
			now,
		});
		await db.insert(tedis).values({
			id: "tedi",
			name: "Tedi",
			slug: "tedi",
			organizationId: ORG,
			runtimeProfileId: "fixture-runtime",
			ownerUserId: userId,
		});
		await db.insert(skillEntries).values({
			id: "skill",
			organizationId: ORG,
			tediId: "tedi",
			title: "Scheduled skill",
			content: "",
		});
		await db.insert(skillSchedules).values({
			id: "schedule",
			organizationId: ORG,
			skillId: "skill",
			tediId: "tedi",
			cron: "0 * * * *",
			params: {},
			nextFireAt: now,
		});
		await db.insert(workItems).values({
			id: "open-task",
			orgId: ORG,
			title: "Open task",
			disposition: "accepted",
			accountableOwnerType: "user",
			accountableOwnerId: userId,
			admissionSpecRevision: "test",
			createdAt: now,
			updatedAt: now,
		});

		expect(await removeMember(db, `${ORG}-member`)).toBe(true);
		expect(await removeMember(db, `${ORG}-member`)).toBe(false);
		expect(await getLiveOsShareSession(db, "guest", now)).toBeUndefined();
		expect(await getOsShareLinkByTokenHash(db, `token-${ORG}`)).toBeUndefined();
		expect(
			await getOsShareLinkByTokenHash(db, "token-other-org"),
		).toBeDefined();
		expect(
			await getScopedOsShareLink(db, { organizationId: ORG, shareLinkId }),
		).toMatchObject({ disabledAt: expect.any(String), revokedAt: null });
		expect(
			await getActiveOsWorkspaceShareLinkByKeyHash(db, space),
		).toBeUndefined();
		expect(await db.select().from(skillSchedules)).toMatchObject([
			{
				enabled: false,
				lastError: expect.stringContaining("no longer a member"),
			},
		]);
		expect(await db.select().from(workItems)).toMatchObject([
			{ id: "open-task", disposition: "accepted", accountableOwnerId: userId },
		]);
		const inbox = (targetId: string) =>
			listWorkInteractionInbox(db, {
				orgId: ORG,
				targetType: "user",
				targetId,
				states: ["open"],
				observedAt: new Date().toISOString(),
			});
		const { data: notices } = await inbox("first");
		expect(notices).toHaveLength(1);
		expect(notices[0]?.request).toMatchObject({
			subject: "Review what member@example.test left behind",
			prompt: expect.stringContaining("[Open task 1](/work/items/open-task)"),
		});
		expect(notices[0]?.request.prompt).toContain("create a replacement link");
		expect(notices[0]?.request.prompt).toContain("turn back on the schedules");
		expect((await inbox(userId)).data).toHaveLength(0);
	});

	it.each(["leave", "demote"])(
		"preserves an active owner when the other owner tries to %s concurrently",
		async (otherAction) => {
			const db = await setup();
			const results = await Promise.all([
				leaveOrganizationMembership(db, {
					organizationId: ORG,
					memberId: "first",
					userId: "first",
				}),
				otherAction === "leave"
					? leaveOrganizationMembership(db, {
							organizationId: ORG,
							memberId: "second",
							userId: "second",
						})
					: updateMemberRole(db, ORG, "second", "admin"),
			]);
			expect(results.filter(Boolean)).toHaveLength(1);
			expect(await countActiveOrganizationOwners(db, ORG)).toBe(1);
		},
	);

	it("revokes only the confirmed member's access and retains a departure record", async () => {
		const db = await setup();
		await db.insert(organizationMembers).values({
			id: "member",
			organizationId: ORG,
			userId: "member",
			email: "member@example.com",
			customPermissions: ["team:manage"],
		});
		const target = {
			organizationId: ORG,
			memberId: "member",
			userId: "member",
		};
		expect(
			await leaveOrganizationMembership(db, { ...target, userId: "first" }),
		).toBe(false);
		expect(await leaveOrganizationMembership(db, target)).toBe(true);
		expect(await leaveOrganizationMembership(db, target)).toBe(false);
		expect(await getMemberById(db, "member")).toMatchObject({
			status: "left",
			customPermissions: null,
		});
		expect(await countActiveOrganizationOwners(db, ORG)).toBe(2);
	});
});
