import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import {
	organizationMembers,
	organizations,
} from "@tedix/db/schema-pg/tables/access";
import { tedis } from "@tedix/db/schema-pg/tables/tedis";
import { createTediEmailAddress } from "@tedix/db/queries/tedi-email/addresses";
import { createRouterClient } from "@orpc/server";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../../test/core-postgres";
import type { BaseContext } from "../orpc";
import { membersContractRouter } from "./members";

const provider = vi.hoisted(() => ({ logout: vi.fn(), management: vi.fn() }));
vi.mock("../../lib/descope-management", () => ({
	getDescopeManagement: provider.management,
}));
beforeEach(() => {
	vi.resetAllMocks();
	provider.logout.mockResolvedValue({ ok: true });
	provider.management.mockImplementation((_env, required) =>
		required
			? {
					management: { user: { logoutUserByUserId: provider.logout } },
				}
			: null,
	);
});

const org = "00000000-0000-4000-8000-000000000001";
const agent = "00000000-0000-4000-8000-000000000002";
const person = "00000000-0000-4000-8000-000000000003";
const otherOrg = "00000000-0000-4000-8000-000000000004";
const tediMember = "00000000-0000-4000-8000-000000000005";
const tediId = "00000000-0000-4000-8000-000000000006";
const TEDI_AVATAR = "https://images.fictional.example/cmo.png";

async function fixture(role = "owner") {
	const { db, engine } = await migratedCoreFixture();
	await db.insert(organizations).values([
		{ id: org, name: "Fictional team", slug: "fictional-team" },
		{ id: otherOrg, name: "Other team", slug: "other-team" },
	]);
	await db.insert(organizationMembers).values([
		{
			id: agent,
			organizationId: org,
			userId: "juniper",
			email: "juniper@example.test",
			role: "member",
			status: "active",
		},
		{
			id: person,
			organizationId: org,
			userId: "river",
			email: "river@example.test",
			name: "River",
			avatarUrl: "https://images.fictional.example/river.png",
			role: "owner",
			status: "active",
		},
		{
			id: tediMember,
			organizationId: org,
			userId: "cmo-provider",
			email: "cmo@fictional.example",
			name: "CMO",
			role: "member",
			status: "active",
		},
	]);
	await db.run(
		sql.raw(
			signInIdentities({
				juniper: "juniper-provider",
				river: "river-provider",
			}),
		),
	);
	await db.insert(tedis).values({
		runtimeProfileId: "fixture-runtime",
		id: tediId,
		organizationId: org,
		name: "cmo",
		slug: "cmo",
		displayName: "CMO",
		descopeUserId: "cmo-provider",
		avatar: TEDI_AVATAR,
	});
	const context = {
		db,
		authType: "user",
		organizationId: org,
		userId: "river",
		userRole: role,
		headers: new Headers(),
		env: {},
		url: new URL("https://api.example.test/rpc/members"),
		user: {
			sub: "river-provider",
			roles: [role],
			permissions: ["team:read", "team:manage"],
		},
	} as BaseContext;
	return {
		db,
		engine,
		client: createRouterClient(membersContractRouter, { context }),
		updateMember: (
			id: string,
			values: Partial<typeof organizationMembers.$inferInsert>,
		) =>
			db
				.update(organizationMembers)
				.set(values)
				.where(eq(organizationMembers.id, id)),
		agentRow: async () =>
			(
				await engine.query<Record<string, unknown>>(
					`SELECT kind, role, status, user_id AS "userId" FROM organization_members WHERE id = $1`,
					[agent],
				)
			).rows[0],
		auditEvent: async (action: string) =>
			(
				await engine.query<Record<string, unknown>>(
					"SELECT actor_id, resource_id FROM audit_events WHERE action = $1",
					[action],
				)
			).rows[0],
	};
}

const seat = { organizationId: org, memberId: agent };
const input = {
	...seat,
	identity: {
		kind: "external_agent" as const,
		displayName: "Juniper",
		representedUserId: "river",
	},
};

const browserInput = {
	...input,
	identity: { ...input.identity, kind: "browser_agent" as const },
};

describe("member avatars resolve from identity data", () => {
	it("shows a tedi-backed member with its tedi's avatar, a person with their own, and initials-only otherwise", async () => {
		const { client } = await fixture();
		const list = await client.listMembers({
			organizationId: org,
			limit: 100,
			offset: 0,
		});
		const byId = new Map(list.data.map((member) => [member.id, member]));
		expect(byId.get(tediMember)).toMatchObject({
			tediId,
			avatarUrl: TEDI_AVATAR,
			kind: "human",
		});
		expect(byId.get(person)).toMatchObject({
			tediId: null,
			avatarUrl: "https://images.fictional.example/river.png",
		});
		expect(byId.get(agent)).toMatchObject({ tediId: null, avatarUrl: null });
	});

	it("ignores a retired tedi and a glyph that is not an image", async () => {
		const { client, db } = await fixture();
		await db.update(tedis).set({ avatar: "🦉" }).where(eq(tedis.id, tediId));
		let member = (
			await client.getMember({ organizationId: org, memberId: tediMember })
		).data;
		expect(member).toMatchObject({ tediId, avatarUrl: null });
		await db
			.update(tedis)
			.set({ avatar: TEDI_AVATAR, retiredAt: "2026-01-01T00:00:00.000Z" })
			.where(eq(tedis.id, tediId));
		member = (
			await client.getMember({ organizationId: org, memberId: tediMember })
		).data;
		expect(member).toMatchObject({ tediId: null, avatarUrl: null });
	});
});

describe("member invitations", () => {
	it("retains the inviter and distinguishes requested from a saved invitation without a provider", async () => {
		const { client, engine } = await fixture();
		const result = await client.inviteMember({
			organizationId: org,
			email: "cedar@example.test",
			role: "member",
		});
		expect(result.data).toMatchObject({
			invitedBy: "river",
			status: "invited",
		});
		// One batch can stamp both rows with the same time.
		const { rows: events } = await engine.query(
			"SELECT actor_id, action FROM audit_events ORDER BY action",
		);
		expect(events).toEqual([
			{ actor_id: "river", action: "member.invitation_created" },
			{ actor_id: "river", action: "member.invite_requested" },
		]);
	});

	it("records who changed a pending member's role and cancelled the invitation", async () => {
		const { client, engine } = await fixture();
		const { data: invited } = await client.inviteMember({
			organizationId: org,
			email: "cedar@example.test",
			role: "member",
		});
		const member = { organizationId: org, memberId: invited.id };
		await client.updateMemberRole({ ...member, role: "viewer" });
		await client.updateMemberRole({ ...member, role: "viewer" });
		await client.removeMember(member);

		const { rows: events } = await engine.query(
			"SELECT actor_id, resource_id, action FROM audit_events WHERE action IN ('member.role_changed', 'member.invitation_cancelled') ORDER BY action",
		);
		expect(events).toEqual([
			{
				actor_id: "river",
				resource_id: invited.id,
				action: "member.invitation_cancelled",
			},
			{
				actor_id: "river",
				resource_id: invited.id,
				action: "member.role_changed",
			},
		]);
	});

	it("refuses a tedi mail address that would reject the email, and accepts it once registered", async () => {
		const { client, db, auditEvent } = await fixture();
		const invitation = {
			organizationId: org,
			email: "Cmo+Guest@tedix.tech",
			role: "member" as const,
		};
		await expect(client.inviteMember(invitation)).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("No invitation was sent"),
		});
		expect(await auditEvent("member.invite_requested")).toBeUndefined();

		await createTediEmailAddress(db, {
			tediId,
			organizationId: org,
			address: invitation.email,
			kind: "plus",
			status: "active",
		});
		expect((await client.inviteMember(invitation)).data.status).toBe("invited");
	});

	it("returns CONFLICT with a readable message when inviting an active member", async () => {
		const { client } = await fixture();
		await expect(
			client.inviteMember({
				organizationId: org,
				email: "River@example.test",
				role: "member",
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message:
				"River@example.test is already an active member of this organization.",
		});
	});
});

describe("member identity", () => {
	it("persists identity and avatar without granting access, and audits the actual actor", async () => {
		const { client, auditEvent } = await fixture();
		const avatarUrl = "https://images.fictional.example/juniper.png";
		await client.setMemberIdentity({
			...input,
			identity: { ...input.identity, avatarUrl },
		});
		await client.setMemberIdentity(input);
		const list = await client.listMembers({
			organizationId: org,
			role: "member",
		});
		expect(list.data.find((member) => member.id === agent)).toMatchObject({
			name: "Juniper",
			kind: "external_agent",
			representedUserId: "river",
			representedUserName: "River",
			avatarUrl,
			role: "member",
			customPermissions: null,
		});
		expect(await auditEvent("member.identity_set")).toMatchObject({
			actor_id: "river",
			resource_id: agent,
		});
		const cleared = await client.setMemberIdentity({
			...input,
			identity: { ...input.identity, avatarUrl: null },
		});
		expect(cleared.data.avatarUrl).toBeNull();
		await client.setMemberIdentity({ ...input, identity: { kind: "human" } });
		expect((await client.getMember(seat)).data).toMatchObject({
			kind: "human",
			representedUserId: null,
		});
	});

	it("rejects a member's attempt to declare representation", async () => {
		const { client, agentRow } = await fixture("member");
		await expect(client.setMemberIdentity(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(await agentRow()).toMatchObject({ kind: "human" });
	});

	it.each([
		{ name: "an elevated membership", values: { role: "admin" } },
		{ name: "a membership without a linked user", values: { userId: null } },
	])("does not turn $name into a browser agent seat", async ({ values }) => {
		const { client, updateMember, agentRow } = await fixture();
		await updateMember(agent, values);
		await expect(client.setMemberIdentity(browserInput)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(await agentRow()).toMatchObject({ kind: "human", ...values });
	});

	it("requires an active, distinct human in the same organization", async () => {
		const { client, updateMember, agentRow } = await fixture();
		await expect(
			client.setMemberIdentity({
				...input,
				identity: { ...input.identity, representedUserId: "juniper" },
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		for (const values of [
			{ status: "deactivated" },
			{ status: "active", organizationId: otherOrg },
			{ organizationId: org, kind: "external_agent" },
		]) {
			await updateMember(person, values);
			await expect(client.setMemberIdentity(input)).rejects.toMatchObject({
				code: "CONFLICT",
			});
		}
		await expect(
			client.setMemberIdentity({ ...input, organizationId: otherOrg }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(await agentRow()).toMatchObject({ kind: "human" });
	});
});

describe("browser agent suspension", () => {
	it("lets the represented member deactivate the seat before provider logout and retry a failed logout", async () => {
		const { client, updateMember, agentRow, auditEvent } = await fixture();
		await client.setMemberIdentity(browserInput);
		await updateMember(person, { role: "member" });
		let statusAtLogout: unknown;
		provider.logout.mockImplementationOnce(async () => {
			statusAtLogout = (await agentRow())?.status;
			return {
				ok: false,
				code: 503,
				error: { errorDescription: "provider unavailable" },
			};
		});
		await expect(client.suspendAgentSeat(seat)).rejects.toThrow();
		expect(statusAtLogout).toBe("deactivated");
		expect((await agentRow())?.status).toBe("deactivated");
		expect(await auditEvent("member.agent_suspended")).toMatchObject({
			actor_id: "river",
		});
		expect(await auditEvent("member.agent_sessions_revoked")).toBeUndefined();
		const retry = await client.suspendAgentSeat(seat);
		expect(retry.data).toMatchObject({
			id: agent,
			status: "deactivated",
			representedUserId: "river",
		});
		expect(provider.logout.mock.calls).toEqual([
			["juniper-provider"],
			["juniper-provider"],
		]);
		expect(await auditEvent("member.agent_sessions_revoked")).toMatchObject({
			actor_id: "river",
		});
	});

	it("does not let the stop switch deactivate an owner membership", async () => {
		const { client, updateMember, agentRow } = await fixture();
		await client.setMemberIdentity(browserInput);
		await updateMember(agent, { role: "owner" });
		await expect(client.suspendAgentSeat(seat)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(await agentRow()).toMatchObject({ role: "owner", status: "active" });
		expect(provider.logout).not.toHaveBeenCalled();
	});

	it("refuses suspension by an unrelated human member or from another organization", async () => {
		const { client, db, updateMember, agentRow } = await fixture();
		await db.insert(organizationMembers).values({
			id: "other-human",
			organizationId: org,
			userId: "maple",
			email: "maple@example.test",
			kind: "human",
			status: "active",
			role: "member",
		});
		await db.run(sql.raw(signInIdentities({ maple: "maple-provider" })));
		await client.setMemberIdentity({
			...browserInput,
			identity: { ...browserInput.identity, representedUserId: "maple" },
		});
		await updateMember(person, { role: "member" });
		await expect(client.suspendAgentSeat(seat)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});

		// Make suspension valid in the other org if the request boundary is bypassed.
		await updateMember(agent, { organizationId: otherOrg });
		await updateMember(person, { organizationId: otherOrg, role: "owner" });
		await expect(
			client.suspendAgentSeat({ ...seat, organizationId: otherOrg }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect((await agentRow())?.status).toBe("active");
		expect(provider.logout).not.toHaveBeenCalled();
	});
});

it.each([
	{
		name: "inviting",
		mutate: (client: MembersClient) =>
			client.inviteMember({
				organizationId: org,
				email: "cedar@example.test",
				role: "member",
			}),
	},
	{
		name: "changing identity",
		mutate: (client: MembersClient) => client.setMemberIdentity(input),
	},
])(
	"leaves memberships unchanged if audit storage fails while $name",
	async ({ mutate }) => {
		const { client, engine } = await fixture();
		const members = async () =>
			(await engine.query("SELECT * FROM organization_members ORDER BY id"))
				.rows;
		const before = await members();
		await engine.exec(`
			CREATE FUNCTION fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION 'audit unavailable'; END $$;
			CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events
			FOR EACH ROW EXECUTE FUNCTION fail_audit();
		`);
		await expect(mutate(client)).rejects.toThrow();
		expect(await members()).toEqual(before);
	},
);

type MembersClient = Awaited<ReturnType<typeof fixture>>["client"];

it("counts all matching members when paginating past the default limit", async () => {
	const { db, client, updateMember } = await fixture();
	const bulk = Array.from({ length: 147 }, (_, index) => ({
		id: `00000000-0000-4000-9000-${String(index).padStart(12, "0")}`,
		organizationId: org,
		userId: `bulk-${index}`,
		email: `bulk-${index}@fictional.example`,
		role: "member" as const,
		status: "active" as const,
	}));
	for (let start = 0; start < bulk.length; start += 10) {
		await db.insert(organizationMembers).values(bulk.slice(start, start + 10));
	}

	await updateMember(tediMember, { status: "deactivated" });
	const page = await client.listMembers({
		organizationId: org,
		limit: 50,
		offset: 100,
		status: "active",
		role: "member",
	});
	expect(page.data).toHaveLength(48);
	expect(page.pagination).toMatchObject({ total: 148, hasMore: false });
});
