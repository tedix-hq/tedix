import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import {
	organizationMembers,
	organizations,
} from "@tedix/db/schema-pg/tables/access";
import { tedis } from "@tedix/db/schema-pg/tables/tedis";
import { workItems } from "@tedix/db/schema-pg/tables/work";
import {
	osShareLinks,
	osWorkspaceResources,
	osWorkspaces,
	workspaceOutputIndex,
} from "@tedix/db/schema-pg/tables/workspaces";
import { connectionInstances } from "@tedix/db/schema-pg/tables/connections";
import { grantOsWorkspaceAccess } from "@tedix/db/queries/os-collaborators/access-grants";
import { isOsWorkspaceVisibleTo } from "@tedix/db/queries/os-workspaces/workspaces";
import { createTediEmailAddress } from "@tedix/db/queries/tedi-email/addresses";
import { listWorkInteractionInbox } from "@tedix/db/queries/work-items/interaction-inbox";
import { createRouterClient } from "@orpc/server";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../../test/core-postgres";
import type { BaseContext } from "../orpc";
import { membersContractRouter } from "./members";
import { osWorkspacesContractRouter } from "./os-workspaces";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import { workspaceTestRequest } from "../../../test/workspace-test-core";
import { handleOsShareOpen } from "../../lib/os-share-redemption";
import { getOsShareMemberEmail } from "@tedix/db/queries/os-share-guests";

const provider = vi.hoisted(() => ({ logout: vi.fn(), management: vi.fn() }));
const schedules = vi.hoisted(() => ({
	list: vi.fn(),
	workspaces: vi.fn(),
	chat: vi.fn(),
	pauseChat: vi.fn(),
}));
vi.mock("./tedis/runtime-admin", () => ({ agentAdminFetch: schedules.list }));
vi.mock("../../lib/descope-management", () => ({
	getDescopeManagement: provider.management,
}));
beforeEach(() => {
	vi.resetAllMocks();
	schedules.list.mockResolvedValue({
		ok: true,
		json: { ok: true, schedules: [] },
	});
	schedules.workspaces.mockResolvedValue([]);
	schedules.chat.mockResolvedValue([]);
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
	const { db, engine, url } = await migratedCoreFixture();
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
		status: "active",
		scope: "organization",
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
		env: {
			WORKSPACE_RUNTIME: {
				listPersonChatWorkspaces: schedules.workspaces,
				listPersonSchedules: schedules.chat,
				changePersonSchedule: schedules.pauseChat,
			},
		},
		url: new URL("https://api.example.test/rpc/members"),
		user: {
			sub: "river-provider",
			roles: [role],
			permissions: ["team:read", "team:manage", "tedis:update"],
		},
	} as BaseContext;
	return {
		db,
		engine,
		context,
		url,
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

describe("member removal handover", () => {
	it("records a sourced result after the recipient opens a file and the departed identity loses access", async () => {
		const { db, client, context, url } = await fixture();
		workspaceOutputFixture(db);
		const people = {
			river: { sub: "river-provider", role: "owner" },
			juniper: { sub: "juniper-provider", role: "member" },
		};
		const osAs = (userId: keyof typeof people) => {
			const { sub, role } = people[userId];
			return createRouterClient(osWorkspacesContractRouter, {
				interceptors: [workspaceTestRequest],
				context: {
					...context,
					userId,
					userRole: role,
					user: {
						...context.user!,
						sub,
						roles: [role],
						permissions: ["os:read", "os:author"],
					},
					env: {
						...context.env,
						CORE_STORE: "postgres",
						CORE_DATABASE_URL: url,
						ENVIRONMENT: "test",
					},
				},
			});
		};
		const departing = osAs("juniper");
		const recipient = osAs("river");
		const { workspace } = await departing.workspaces.create({
			name: "Handover files",
			visibility: "private",
		});
		const { workspace: studio } = await departing.workspaces.create({
			name: "Studio",
			visibility: "org",
		});
		const content = {
			kind: "document" as const,
			blocks: [{ type: "paragraph" as const, text: "The local handover file" }],
		};
		const { output } = await departing.outputs.create({
			kind: "document",
			title: "Handover note",
			workspaceId: workspace.id,
			content,
		});
		const outputRef = { outputId: output.id, workspaceId: workspace.id };
		await expect(departing.outputs.get(outputRef)).resolves.toMatchObject({
			currentRevision: { content },
		});
		await expect(recipient.outputs.get(outputRef)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});

		const publicId = "LocalStudioViewerLink1";
		await db.insert(osShareLinks).values({
			id: crypto.randomUUID(),
			organizationId: org,
			resourceType: "workspace",
			resourceId: studio.id,
			publicId,
			tokenHash: "local-studio-token",
			access: "organization",
			role: "viewer",
			createdByKind: "user",
			createdById: "juniper",
		});
		const openLink = (userId: keyof typeof people) =>
			handleOsShareOpen(
				db,
				publicId,
				org,
				async (link) =>
					Boolean(
						await getOsShareMemberEmail(db, link.organizationId, {
							userId: people[userId].sub,
						}),
					),
				async () => ({ userId: people[userId].sub, email: null }),
			);
		for (const userId of ["river", "juniper"] as const) {
			const response = await openLink(userId);
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({
				access: "organization",
				share: { role: "viewer" },
			});
		}

		const target = { organizationId: org, memberId: agent };
		const preview = await client.removalPreview(target);
		await client.removeMember({
			...target,
			newOwnerMemberId: person,
			reviewedInventory: preview.reviewedInventory,
		});
		await expect(recipient.outputs.get(outputRef)).resolves.toMatchObject({
			currentRevision: { content },
		});
		await expect(departing.outputs.get(outputRef)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect((await openLink("juniper")).status).toBe(404);
		const after = await openLink("river");
		expect(after.status).toBe(200);
		expect(await after.json()).toMatchObject({
			access: "organization",
			share: { role: "viewer" },
		});

		const history = await client.listRemovals({ organizationId: org });
		const record = { organizationId: org, removalId: history.data[0]!.id };
		await expect(client.getRemoval(record)).resolves.toMatchObject({
			checks: [],
		});
		const result = {
			check: "files" as const,
			status: "passed" as const,
			source: "Local output read: River opened Handover note after removal.",
		};
		await expect(
			client.recordRemovalCheck({
				...record,
				result,
				organizationId: otherOrg,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const saved = await client.recordRemovalCheck({ ...record, result });
		expect(saved).toMatchObject({
			...result,
			recordedBy: "River",
			recordedAt: expect.any(String),
		});
		await expect(client.getRemoval(record)).resolves.toMatchObject({
			checks: [saved],
		});
	});

	it("names only readable items, refuses stale or foreign handovers, and keeps private files with the workspace", async () => {
		const { db, client, agentRow } = await fixture();
		const target = { organizationId: org, memberId: agent };
		const workspaceId = crypto.randomUUID();
		const fileId = crypto.randomUUID();
		const uploadOnlyId = crypto.randomUUID();
		const taskId = crypto.randomUUID();
		const teamWorkspaceId = crypto.randomUUID();
		const teamLinkId = crypto.randomUUID();
		const privateLinkId = crypto.randomUUID();
		const time = new Date().toISOString();
		const fileTitle = "Contents only the new owner should be able to see";
		await db.insert(osWorkspaces).values({
			id: workspaceId,
			organizationId: org,
			name: "Confidential workspace",
			visibility: "private",
			ownerUserId: "juniper",
			createdByKind: "user",
			createdById: "juniper",
		});
		await db.insert(osWorkspaces).values({
			id: teamWorkspaceId,
			organizationId: org,
			name: "Studio",
			visibility: "org",
			createdByKind: "user",
			createdById: "juniper",
		});
		await db.insert(osShareLinks).values([
			{
				id: teamLinkId,
				organizationId: org,
				resourceType: "workspace",
				resourceId: teamWorkspaceId,
				note: "Studio guest link",
				tokenHash: "team-fixture-token",
				createdByKind: "user",
				createdById: "juniper",
			},
			{
				id: privateLinkId,
				organizationId: org,
				resourceType: "output",
				resourceId: fileId,
				note: "Confidential file link",
				tokenHash: "private-fixture-token",
				createdByKind: "user",
				createdById: "juniper",
			},
		]);
		await db.insert(workspaceOutputIndex).values({
			id: crypto.randomUUID(),
			organizationId: org,
			workspaceId,
			outputId: fileId,
			revisionId: crypto.randomUUID(),
			revision: 1,
			isCurrent: 1,
			outputKind: "document",
			title: fileTitle,
			status: "active",
			accessEnvelope: '{"version":1,"sources":[]}',
			outputCreatedByKind: "user",
			outputCreatedById: "juniper",
			outputCreatedAt: time,
			revisionCreatedByKind: "user",
			revisionCreatedById: "juniper",
			revisionCreatedAt: time,
			updatedAt: time,
		});
		await db.insert(osWorkspaceResources).values(
			[fileId, uploadOnlyId].map((id) => ({
				id,
				organizationId: org,
				workspaceId,
				providerId: "tedix",
				connectionScope: "tenant",
				resourceType: "file",
				providerResourceId: id,
				name: "Confidential upload",
				createdByKind: "user",
				createdById: "juniper",
			})),
		);
		await db.insert(workItems).values({
			id: taskId,
			orgId: org,
			title: "Confidential task",
			workspaceId,
			disposition: "accepted",
			executorType: "human",
			executorId: "juniper",
			accountableOwnerType: "user",
			accountableOwnerId: "juniper",
			stewardType: "user",
			stewardId: "juniper",
			admissionSpecRevision: "fixture",
			metadata: { repeats: { frequency: "daily" }, repeatsSetBy: "juniper" },
			createdAt: time,
		});
		const [before] = await db
			.select()
			.from(osWorkspaces)
			.where(eq(osWorkspaces.id, workspaceId));
		expect(isOsWorkspaceVisibleTo(before!, { userIds: ["river"] })).toBe(false);
		const preview = await client.removalPreview(target);
		expect(preview.counts).toMatchObject({
			openTasks: 1,
			privateWorkspaces: 1,
			privateFiles: 2,
			connections: 0,
			repeatingTasks: 1,
		});
		expect(preview.items.transfers).toEqual(
			expect.arrayContaining([
				{ id: teamLinkId, kind: "shareLink", title: "Studio guest link" },
				{ kind: "file", hiddenCount: 2 },
				{ kind: "task", hiddenCount: 1 },
				{ kind: "shareLink", hiddenCount: 1 },
			]),
		);
		expect(JSON.stringify(preview)).not.toMatch(
			/Confidential|Contents only|juniper-provider|fixture-token/,
		);
		expect(JSON.stringify(preview)).not.toContain(privateLinkId);
		await expect(client.removeMember(target)).rejects.toMatchObject({
			code: "CONFLICT",
		});

		const connection = {
			id: crypto.randomUUID(),
			ownerUserId: "juniper",
			organizationId: org,
			providerId: "fixture",
			label: "Organization account",
			tokenIds: ["bound-provider-grant"],
			createdAt: time,
			updatedAt: time,
		};
		const personal = {
			...connection,
			id: crypto.randomUUID(),
			organizationId: null,
			label: "Personal account",
		};
		const missingGrant = {
			...connection,
			id: crypto.randomUUID(),
			label: "Studio publishing account",
			tokenIds: [],
		};
		await db
			.insert(connectionInstances)
			.values([connection, personal, missingGrant]);
		await expect(
			client.removeMember({
				...target,
				newOwnerMemberId: person,
				reviewedInventory: preview.reviewedInventory,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await agentRow()).toMatchObject({ status: "active" });
		await grantOsWorkspaceAccess(db, {
			organizationId: org,
			workspaceId,
			now: time,
			edges: [
				{
					kind: "user",
					targetUserId: "river-provider",
					sharerUserId: "juniper",
					role: "build",
				},
			],
		});
		const fresh = await client.removalPreview(target);
		expect(fresh.items.transfers).toEqual(
			expect.arrayContaining([
				{ id: taskId, kind: "task", title: "Confidential task" },
				{ id: fileId, kind: "file", title: fileTitle },
				{ id: connection.id, kind: "connection", title: connection.label },
			]),
		);
		expect(fresh.items.needsAccount).toEqual([
			{ id: missingGrant.id, kind: "connection", title: missingGrant.label },
		]);
		expect(JSON.stringify(fresh)).not.toMatch(
			/Personal account|bound-provider-grant/,
		);
		await expect(
			client.removeMember({
				...target,
				newOwnerMemberId: otherOrg,
				reviewedInventory: fresh.reviewedInventory,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			client.removeMember({
				...target,
				newOwnerMemberId: person,
				reviewedInventory: fresh.reviewedInventory,
			}),
		).resolves.toMatchObject({ success: true });
		expect(await agentRow()).toMatchObject({ status: "left" });
		const [after] = await db
			.select()
			.from(osWorkspaces)
			.where(eq(osWorkspaces.id, workspaceId));
		expect(after).toMatchObject({
			ownerUserId: "river-provider",
			visibility: "private",
			createdById: "juniper",
		});
		expect(
			isOsWorkspaceVisibleTo(after!, { userIds: ["river-provider"] }),
		).toBe(true);
		expect(
			isOsWorkspaceVisibleTo(after!, { userIds: ["another-member"] }),
		).toBe(false);
		expect(
			await db
				.select({ title: workspaceOutputIndex.title })
				.from(workspaceOutputIndex)
				.where(eq(workspaceOutputIndex.workspaceId, workspaceId)),
		).toEqual([{ title: fileTitle }]);
		const [task] = await db
			.select()
			.from(workItems)
			.where(eq(workItems.id, taskId));
		expect(task).toMatchObject({
			accountableOwnerId: "river",
			executorId: "river",
			metadata: { repeats: { frequency: "daily" }, repeatsSetBy: "river" },
		});
		const history = await client.listRemovals({ organizationId: org });
		expect(history.data).toEqual([
			expect.objectContaining({
				memberId: agent,
				email: "juniper@example.test",
				removedBy: "River",
				removedAt: expect.any(String),
			}),
		]);
		const removalId = history.data[0]!.id;
		const record = await client.getRemoval({ organizationId: org, removalId });
		expect(record.items).toEqual(
			expect.arrayContaining([
				{
					id: taskId,
					kind: "task",
					title: "Confidential task",
					newOwner: "River",
				},
				{
					id: taskId,
					kind: "taskStewardship",
					title: "Confidential task",
					newOwner: null,
				},
				{ id: fileId, kind: "file", title: fileTitle, newOwner: "River" },
				{
					id: uploadOnlyId,
					kind: "file",
					title: "Confidential upload",
					newOwner: "River",
				},
				{
					id: workspaceId,
					kind: "workspace",
					title: "Confidential workspace",
					newOwner: "River",
				},
				{
					id: connection.id,
					kind: "connection",
					title: connection.label,
					newOwner: "River",
				},
				{
					id: taskId,
					kind: "repeatingTask",
					title: "Confidential task",
					newOwner: "River",
				},
			]),
		);
		expect(JSON.stringify(record)).not.toContain("bound-provider-grant");
		await expect(
			client.getRemoval({ organizationId: otherOrg, removalId }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const inbox = await listWorkInteractionInbox(db, {
			orgId: org,
			targetType: "user",
			targetId: "river",
			states: ["open"],
			observedAt: new Date().toISOString(),
		});
		expect(inbox.data).toEqual([
			expect.objectContaining({
				request: expect.objectContaining({
					prompt: expect.stringContaining(
						`[Open task 1](/work/items/${taskId})`,
					),
				}),
			}),
		]);
		expect(
			await db
				.select({ id: osWorkspaceResources.id })
				.from(osWorkspaceResources)
				.where(eq(osWorkspaceResources.workspaceId, workspaceId)),
		).toHaveLength(2);
		const accounts = await db.select().from(connectionInstances);
		expect(accounts).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: connection.id,
					ownerUserId: "river",
					tokenIds: connection.tokenIds,
				}),
				expect.objectContaining({ id: personal.id, ownerUserId: "juniper" }),
			]),
		);
	});

	it("keeps checked ownership visible when a host fails and requires the exact partial inventory to remove", async () => {
		const { db, client, agentRow } = await fixture();
		await db
			.update(tedis)
			.set({ ownerUserId: "juniper" })
			.where(eq(tedis.id, tediId));
		await db.insert(tedis).values({
			runtimeProfileId: "fixture-runtime",
			id: crypto.randomUUID(),
			organizationId: org,
			name: "Offline tedi",
			slug: "offline-tedi",
		});
		let failed = {
			ok: true,
			status: 200,
			json: { ok: true, schedules: [], error: "Private runtime details" },
		};
		schedules.list.mockImplementation(async (_context, host) =>
			host.slug === "offline-tedi"
				? failed
				: {
						ok: true,
						status: 200,
						json: {
							ok: true,
							schedules: [
								{ id: "weekly", callback: "onCronFire", kind: "cron" },
							],
						},
					},
		);

		const preview = await client.removalPreview(seat);
		expect(preview.counts).toMatchObject({ tedis: 1, repeatingTasks: 1 });
		expect(preview.uncheckedScheduleHosts).toEqual([
			{
				slug: "offline-tedi",
				reason: "The runtime could not read all schedules",
			},
		]);
		const reviewed = {
			...seat,
			newOwnerMemberId: person,
			reviewedInventory: preview.reviewedInventory,
		};
		await expect(client.removeMember(reviewed)).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("acknowledge"),
		});
		failed = { ...failed, ok: false, status: 503 };
		await expect(
			client.removeMember({ ...reviewed, acceptUncheckedScheduleHosts: true }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("Review what this person owns again"),
		});
		expect(await agentRow()).toMatchObject({ status: "active" });

		const fresh = await client.removalPreview(seat);
		expect(fresh.uncheckedScheduleHosts).toEqual([
			{ slug: "offline-tedi", reason: "The runtime returned HTTP 503" },
		]);
		await expect(
			client.removeMember({
				...reviewed,
				reviewedInventory: fresh.reviewedInventory,
				acceptUncheckedScheduleHosts: true,
			}),
		).resolves.toMatchObject({ success: true });
		const [removal] = (await client.listRemovals({ organizationId: org })).data;
		expect(
			await client.getRemoval({ organizationId: org, removalId: removal!.id }),
		).toMatchObject({
			items: expect.arrayContaining([
				expect.objectContaining({ kind: "repeatingTask", id: "cmo:weekly" }),
			]),
		});
	});

	it("requires a fresh tedi author and a separate chat pause before removal", async () => {
		const { client, agentRow } = await fixture();
		const nextRunAt = "2027-01-10T09:00:00.000Z";
		const job = {
			id: "weekly",
			name: "Weekly stock review",
			callback: "onCronFire",
			source: "tool",
			kind: "every",
			scheduledBy: "juniper",
			message: "Private tedi instructions",
			nextRunAt,
		};
		schedules.list.mockImplementation(
			async (_context, _tedi, path, request) => {
				if (path === "/__admin/schedules/offboarding") {
					expect(request.body).toEqual({
						id: "weekly",
						expectedScheduledBy: "juniper",
						action: "authorize",
						scheduledBy: "river-provider",
						instructions: "Check the new stock list.",
					});
					job.scheduledBy = request.body.scheduledBy;
					return { ok: true, json: { ok: true, nextRunAt } };
				}
				return { ok: true, json: { ok: true, schedules: [job] } };
			},
		);
		const chat = {
			id: "private-digest",
			kind: "task",
			repeatMinutes: 60,
			calendarRepeat: null,
			conversationTitle: "Private conversation",
			text: "Private chat instructions",
			nextRunAt,
			paused: false,
		};
		schedules.workspaces.mockResolvedValue(["fixture-workspace"]);
		schedules.chat.mockImplementation(async (_scope, userId) =>
			userId === "juniper" ? [chat] : [],
		);
		schedules.pauseChat.mockImplementation(
			async (scope, userId, id, change) => {
				expect([scope, userId, id, change]).toEqual([
					{ organizationId: org, workspaceId: "fixture-workspace" },
					"juniper",
					"private-digest",
					{ action: "pause" },
				]);
				chat.paused = true;
				return { updated: true };
			},
		);

		const preview = await client.removalPreview(seat);
		expect(preview.counts.repeatingTasks).toBe(2);
		expect(preview.repeatingTaskDetails).toEqual([
			expect.objectContaining({
				title: "Repeating chat task",
				canAuthorize: false,
			}),
			expect.objectContaining({
				title: "Weekly stock review",
				status: "needs_authorization",
				nextRunAt,
				canAuthorize: true,
			}),
		]);
		expect(JSON.stringify(preview)).not.toMatch(
			/instructions|Private conversation/,
		);
		await expect(client.removeMember(seat)).rejects.toMatchObject({
			code: "CONFLICT",
		});

		const tedi = preview.repeatingTaskDetails![1]!.schedule;
		const authorize = {
			...seat,
			change: {
				action: "authorize" as const,
				schedule: tedi,
				instructions: "Check the new stock list.",
			},
		};
		await expect(
			client.changeRemovalSchedule(authorize),
		).resolves.toMatchObject({
			status: "authorized",
			nextRunAt,
		});
		await expect(client.changeRemovalSchedule(authorize)).rejects.toMatchObject(
			{ code: "CONFLICT" },
		);
		await expect(client.removeMember(seat)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(await agentRow()).toMatchObject({ status: "active" });
		await expect(
			client.changeRemovalSchedule({
				...seat,
				change: {
					action: "pause",
					schedule: preview.repeatingTaskDetails![0]!.schedule,
				},
			}),
		).resolves.toMatchObject({ status: "paused", nextRunAt: null });
		expect((await client.removalPreview(seat)).blockedByRepeatingTasks).toBe(
			false,
		);
		await expect(client.removeMember(seat)).resolves.toMatchObject({
			success: true,
		});
		const [removal] = (await client.listRemovals({ organizationId: org })).data;
		expect(
			await client.getRemoval({ organizationId: org, removalId: removal!.id }),
		).toMatchObject({
			scheduleChanges: expect.arrayContaining([
				expect.objectContaining({
					schedule: tedi,
					status: "authorized",
					nextRunAt,
				}),
				expect.objectContaining({
					title: "Repeating chat task",
					status: "paused",
					nextRunAt: null,
				}),
			]),
		});
	});
});

it("keeps removal records private even when a non-admin has team permissions", async () => {
	const { client } = await fixture("member");
	await expect(
		client.removalPreview({ organizationId: org, memberId: agent }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	await expect(
		client.listRemovals({ organizationId: org }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	await expect(
		client.getRemoval({ organizationId: org, removalId: agent }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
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
