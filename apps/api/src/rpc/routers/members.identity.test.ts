import { createRouterClient } from "@orpc/server";
import { DatabaseSync } from "node:sqlite";
import { eq } from "drizzle-orm";
import { createDbClient } from "@tedix/db/client";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { organizations } from "@tedix/db/schema/organizations";
import { tedis } from "@tedix/db/schema/tedis";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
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
	const sqlite = new DatabaseSync(":memory:");
	// The tedi row's optional runtime-profile references are not under test.
	sqlite.exec("PRAGMA foreign_keys = OFF");
	sqlite.exec(
		schemaDdl(organizations, organizationMembers, auditEvents, tedis),
	);
	const db = createDbClient(createD1Facade(sqlite));
	await db.insert(organizations).values([
		{ id: org, name: "Fictional team", slug: "fictional-team" },
		{ id: otherOrg, name: "Other team", slug: "other-team" },
	]);
	await db.insert(organizationMembers).values([
		{
			id: agent,
			organizationId: org,
			descopeUserId: "juniper-provider",
			userId: "juniper",
			email: "juniper@example.test",
			role: "member",
			status: "active",
		},
		{
			id: person,
			organizationId: org,
			descopeUserId: "river-provider",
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
			descopeUserId: "cmo-provider",
			email: "cmo@fictional.example",
			name: "CMO",
			role: "member",
			status: "active",
		},
	]);
	await db.insert(tedis).values({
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
		sqlite,
		client: createRouterClient(membersContractRouter, { context }),
		updateMember: (
			id: string,
			values: Partial<typeof organizationMembers.$inferInsert>,
		) =>
			db
				.update(organizationMembers)
				.set(values)
				.where(eq(organizationMembers.id, id)),
		agentRow: () =>
			sqlite
				.prepare(
					"SELECT kind, role, status, user_id AS userId FROM organization_members WHERE id = ?",
				)
				.get(agent),
		auditEvent: (action: string) =>
			sqlite
				.prepare(
					"SELECT actor_id, resource_id FROM audit_events WHERE action = ?",
				)
				.get(action),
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
		const { client, sqlite } = await fixture();
		const result = await client.inviteMember({
			organizationId: org,
			email: "cedar@example.test",
			role: "member",
		});
		expect(result.data).toMatchObject({
			invitedBy: "river",
			status: "invited",
		});
		const events = sqlite
			.prepare("SELECT actor_id, action FROM audit_events ORDER BY rowid")
			.all();
		expect(events).toEqual([
			{ actor_id: "river", action: "member.invite_requested" },
			{ actor_id: "river", action: "member.invitation_created" },
		]);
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
		expect(auditEvent("member.identity_set")).toMatchObject({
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
		expect(agentRow()).toMatchObject({ kind: "human" });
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
		expect(agentRow()).toMatchObject({ kind: "human", ...values });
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
		expect(agentRow()).toMatchObject({ kind: "human" });
	});
});

describe("browser agent suspension", () => {
	it("lets the represented member deactivate the seat before provider logout and retry a failed logout", async () => {
		const { client, updateMember, agentRow, auditEvent } = await fixture();
		await client.setMemberIdentity(browserInput);
		await updateMember(person, { role: "member" });
		let statusAtLogout: unknown;
		provider.logout.mockImplementationOnce(async () => {
			statusAtLogout = agentRow()?.status;
			return {
				ok: false,
				code: 503,
				error: { errorDescription: "provider unavailable" },
			};
		});
		await expect(client.suspendAgentSeat(seat)).rejects.toThrow();
		expect(statusAtLogout).toBe("deactivated");
		expect(agentRow()?.status).toBe("deactivated");
		expect(auditEvent("member.agent_suspended")).toMatchObject({
			actor_id: "river",
		});
		expect(auditEvent("member.agent_sessions_revoked")).toBeUndefined();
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
		expect(auditEvent("member.agent_sessions_revoked")).toMatchObject({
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
		expect(agentRow()).toMatchObject({ role: "owner", status: "active" });
		expect(provider.logout).not.toHaveBeenCalled();
	});

	it("refuses suspension by an unrelated human member or from another organization", async () => {
		const { client, db, updateMember, agentRow } = await fixture();
		await db.insert(organizationMembers).values({
			id: "other-human",
			organizationId: org,
			userId: "maple",
			descopeUserId: "maple-provider",
			email: "maple@example.test",
			kind: "human",
			status: "active",
			role: "member",
		});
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
		expect(agentRow()?.status).toBe("active");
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
		const { client, sqlite } = await fixture();
		const members = () =>
			sqlite.prepare("SELECT * FROM organization_members ORDER BY id").all();
		const before = members();
		sqlite.exec(
			"CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END",
		);
		await expect(mutate(client)).rejects.toThrow();
		expect(members()).toEqual(before);
	},
);

type MembersClient = Awaited<ReturnType<typeof fixture>>["client"];

it("counts all matching members when paginating past the default limit", async () => {
	const { db, client, updateMember } = await fixture();
	const bulk = Array.from({ length: 147 }, (_, index) => ({
		id: `00000000-0000-4000-9000-${String(index).padStart(12, "0")}`,
		organizationId: org,
		descopeUserId: `bulk-provider-${index}`,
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
