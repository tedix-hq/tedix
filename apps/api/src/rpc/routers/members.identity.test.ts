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
	};
}

const input = {
	organizationId: org,
	memberId: agent,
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
		expect(
			(await client.getMember({ organizationId: org, memberId: tediMember }))
				.data,
		).toMatchObject({ tediId, avatarUrl: TEDI_AVATAR });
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

	it("stores an external agent's own avatar through its identity and keeps it when omitted", async () => {
		const { client } = await fixture();
		const avatarUrl = "https://images.fictional.example/juniper.png";
		const saved = await client.setMemberIdentity({
			...input,
			identity: { ...input.identity, avatarUrl },
		});
		expect(saved.data).toMatchObject({ kind: "external_agent", avatarUrl });
		const kept = await client.setMemberIdentity(input);
		expect(kept.data.avatarUrl).toBe(avatarUrl);
		const cleared = await client.setMemberIdentity({
			...input,
			identity: { ...input.identity, avatarUrl: null },
		});
		expect(cleared.data.avatarUrl).toBeNull();
		await expect(
			client.setMemberIdentity({
				...input,
				identity: { ...input.identity, avatarUrl: "not a url" },
			}),
		).rejects.toThrow();
	});
});

describe("browser agent member identity", () => {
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
			role: "member",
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
		const { client, sqlite } = await fixture();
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
		expect(
			sqlite
				.prepare("SELECT count(*) AS count FROM organization_members")
				.get(),
		).toMatchObject({ count: 3 });
	});

	it("refuses an invite before side effects when the initiating audit cannot be stored", async () => {
		const { client, sqlite } = await fixture();
		sqlite.exec(
			"CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END",
		);
		await expect(
			client.inviteMember({
				organizationId: org,
				email: "cedar@example.test",
				role: "member",
			}),
		).rejects.toThrow();
		expect(
			sqlite
				.prepare("SELECT count(*) AS count FROM organization_members")
				.get(),
		).toMatchObject({ count: 3 });
	});

	it("persists identity, resolves an off-page person, and audits the actual actor without changing role", async () => {
		const { client, sqlite } = await fixture();
		const result = await client.setMemberIdentity(input);
		expect(result.data).toMatchObject({
			name: "Juniper",
			kind: "external_agent",
			representedUserId: "river",
			role: "member",
			customPermissions: null,
		});
		const list = await client.listMembers({
			organizationId: org,
			limit: 100,
			offset: 0,
		});
		const agents = list.data.filter((member) => member.id === agent);
		expect(agents).toHaveLength(1);
		expect(agents[0]?.representedUserName).toBe("River");
		const event = sqlite
			.prepare(
				"SELECT actor_id, action, resource_id FROM audit_events WHERE action = 'member.identity_set'",
			)
			.get();
		expect(event).toMatchObject({
			actor_id: "river",
			action: "member.identity_set",
			resource_id: agent,
		});
		await client.setMemberIdentity({ ...input, identity: { kind: "human" } });
		expect(
			(await client.getMember({ organizationId: org, memberId: agent })).data,
		).toMatchObject({ kind: "human", representedUserId: null, role: "member" });
	});

	it("rejects a member's attempt to declare representation", async () => {
		const { client, sqlite } = await fixture("member");
		await expect(client.setMemberIdentity(input)).rejects.toThrow();
		expect(
			sqlite
				.prepare("SELECT kind FROM organization_members WHERE id = ?")
				.get(agent),
		).toMatchObject({ kind: "human" });
	});

	it("refuses to turn an elevated membership into a browser agent seat", async () => {
		const { client, db, sqlite } = await fixture();
		await db
			.update(organizationMembers)
			.set({ role: "admin" })
			.where(eq(organizationMembers.id, agent));
		await expect(client.setMemberIdentity(browserInput)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(
			sqlite
				.prepare("SELECT kind, role FROM organization_members WHERE id = ?")
				.get(agent),
		).toMatchObject({ kind: "human", role: "admin" });
	});

	it("requires the browser seat's own linked user identity", async () => {
		const { client, db, sqlite } = await fixture();
		await db
			.update(organizationMembers)
			.set({ userId: null })
			.where(eq(organizationMembers.id, agent));
		await expect(client.setMemberIdentity(browserInput)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(
			sqlite
				.prepare("SELECT kind FROM organization_members WHERE id = ?")
				.get(agent),
		).toMatchObject({ kind: "human" });
	});

	it("lets the represented human suspend a seat without team administration and keeps its audit identity", async () => {
		const { client, db, sqlite } = await fixture();
		await client.setMemberIdentity(browserInput);
		await db
			.update(organizationMembers)
			.set({ role: "member" })
			.where(eq(organizationMembers.id, person));
		const result = await client.suspendAgentSeat({
			organizationId: org,
			memberId: agent,
		});
		expect(result.data).toMatchObject({
			id: agent,
			kind: "browser_agent",
			status: "deactivated",
			representedUserId: "river",
		});
		expect(
			sqlite
				.prepare(
					"SELECT actor_id, metadata FROM audit_events WHERE action = 'member.agent_suspended'",
				)
				.get(),
		).toMatchObject({ actor_id: "river" });
		await expect(
			client.suspendAgentSeat({ organizationId: otherOrg, memberId: agent }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("revokes the seat's provider sessions only after deactivation and permits a failed revocation to be retried", async () => {
		const { client, sqlite } = await fixture();
		await client.setMemberIdentity(browserInput);
		provider.logout.mockImplementationOnce(async (subject: string) => {
			expect(subject).toBe("juniper-provider");
			expect(
				sqlite
					.prepare("SELECT status FROM organization_members WHERE id = ?")
					.get(agent),
			).toMatchObject({ status: "deactivated" });
			return {
				ok: false,
				code: 503,
				error: { errorDescription: "provider unavailable" },
			};
		});
		await expect(
			client.suspendAgentSeat({ organizationId: org, memberId: agent }),
		).rejects.toThrow();
		expect(
			sqlite
				.prepare("SELECT status FROM organization_members WHERE id = ?")
				.get(agent),
		).toMatchObject({ status: "deactivated" });
		expect(
			sqlite
				.prepare(
					"SELECT count(*) AS count FROM audit_events WHERE action = 'member.agent_sessions_revoked'",
				)
				.get(),
		).toMatchObject({ count: 0 });
		await client.suspendAgentSeat({ organizationId: org, memberId: agent });
		expect(provider.logout).toHaveBeenCalledTimes(2);
		expect(
			sqlite
				.prepare(
					"SELECT actor_id FROM audit_events WHERE action = 'member.agent_sessions_revoked'",
				)
				.get(),
		).toMatchObject({ actor_id: "river" });
	});

	it("does not report provider revocation when management access is unavailable", async () => {
		const { client, sqlite } = await fixture();
		await client.setMemberIdentity(browserInput);
		provider.management.mockImplementationOnce(() => {
			throw new Error("Descope management key not configured");
		});
		await expect(
			client.suspendAgentSeat({ organizationId: org, memberId: agent }),
		).rejects.toThrow("Descope management key not configured");
		expect(provider.logout).not.toHaveBeenCalled();
		expect(
			sqlite
				.prepare("SELECT status FROM organization_members WHERE id = ?")
				.get(agent),
		).toMatchObject({ status: "deactivated" });
	});

	it("does not let the agent stop switch deactivate an owner membership", async () => {
		const { client, db, sqlite } = await fixture();
		await client.setMemberIdentity(browserInput);
		await db
			.update(organizationMembers)
			.set({ role: "owner" })
			.where(eq(organizationMembers.id, agent));
		await expect(
			client.suspendAgentSeat({ organizationId: org, memberId: agent }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(
			sqlite
				.prepare("SELECT role, status FROM organization_members WHERE id = ?")
				.get(agent),
		).toMatchObject({ role: "owner", status: "active" });
		expect(provider.logout).not.toHaveBeenCalled();
	});

	it("refuses suspension by an unrelated human member", async () => {
		const { client, db, sqlite } = await fixture();
		await client.setMemberIdentity(browserInput);
		await db
			.update(organizationMembers)
			.set({ role: "member" })
			.where(eq(organizationMembers.id, person));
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
		await db
			.update(organizationMembers)
			.set({ representedUserId: "maple" })
			.where(eq(organizationMembers.id, agent));
		await expect(
			client.suspendAgentSeat({ organizationId: org, memberId: agent }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(
			sqlite
				.prepare("SELECT status FROM organization_members WHERE id = ?")
				.get(agent),
		).toMatchObject({ status: "active" });
		expect(provider.logout).not.toHaveBeenCalled();
	});

	it("leaves identity unchanged if its audit intent cannot be persisted", async () => {
		const { client, sqlite } = await fixture();
		sqlite.exec(
			"CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END",
		);
		await expect(client.setMemberIdentity(input)).rejects.toThrow();
		expect(
			sqlite
				.prepare("SELECT kind, role FROM organization_members WHERE id = ?")
				.get(agent),
		).toMatchObject({ kind: "human", role: "member" });
	});

	it("rejects self, missing, inactive, cross-org and agent representation", async () => {
		const { client, db } = await fixture();
		for (const representedUserId of ["juniper", "absent"]) {
			await expect(
				client.setMemberIdentity({
					...input,
					identity: { ...input.identity, representedUserId },
				}),
			).rejects.toThrow();
		}
		await db
			.update(organizationMembers)
			.set({ status: "deactivated" })
			.where(eq(organizationMembers.id, person));
		await expect(client.setMemberIdentity(input)).rejects.toThrow();
		await db
			.update(organizationMembers)
			.set({ status: "active", organizationId: otherOrg })
			.where(eq(organizationMembers.id, person));
		await expect(client.setMemberIdentity(input)).rejects.toThrow();
		await db
			.update(organizationMembers)
			.set({ organizationId: org, kind: "external_agent" })
			.where(eq(organizationMembers.id, person));
		await expect(client.setMemberIdentity(input)).rejects.toThrow();
		await expect(
			client.setMemberIdentity({ ...input, organizationId: otherOrg }),
		).rejects.toThrow();
	});
});

it("counts all matching members when paginating past the default limit", async () => {
	const { db, client } = await fixture();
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

	const input = { organizationId: org, limit: 50, offset: 50 };
	const page = await client.listMembers(input);
	expect(page.data).toHaveLength(50);
	expect(page.pagination).toEqual({
		limit: 50,
		offset: 50,
		total: 150,
		hasMore: true,
	});

	await db
		.update(organizationMembers)
		.set({ status: "deactivated" })
		.where(eq(organizationMembers.id, tediMember));
	const filtered = await client.listMembers({
		...input,
		offset: 100,
		status: "active",
		role: "member",
	});
	expect(filtered.data).toHaveLength(48);
	expect(filtered.pagination).toMatchObject({ total: 148, hasMore: false });
});
