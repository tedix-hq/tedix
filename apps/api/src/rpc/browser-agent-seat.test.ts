import { call, os } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { suspendBrowserAgentSeat } from "@tedix/db/queries/member-seats";
import { organizations } from "@tedix/db/schema/organizations";
import { workItems } from "@tedix/db/schema/work-items";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { addWorkItemComment } from "@tedix/db/queries/work-items/comments";
import { toJsonRecord } from "@tedix/db/utils/json";
import { describe, expect, it, vi } from "vite-plus/test";
import { auditActor, emitAuditEvent } from "./audit-helpers";
import { bindBrowserAgentSeat } from "./browser-agent-seat";
import {
	AUTHZ,
	withPermission,
	userHoldsPermission,
} from "./orpc-authorization";
import { withAuth } from "./orpc-forwarded-identity";
import { type BaseContext } from "./orpc";
import { verifiedWorkItemCommentAuthor } from "./routers/work-items-principal";
import { insertKernelRuntimeEvent } from "./routers/kernel/kernel-event-writes";
import { defaultHomeConversationIdForCaller } from "./routers/kernel/conversation-origin";
import { normalizeHomeMessage } from "./routers/kernel-runtime/policy-normalization";
import { resolveCreator } from "./routers/workspace-request-context";

const now = "2026-10-01T12:00:00.000Z";
type MemberOverrides = Partial<typeof organizationMembers.$inferInsert>;
async function fixture(
	overrides: { seat?: MemberOverrides; owner?: MemberOverrides } = {},
) {
	const sqlite = createMigratedSqlite();
	const db = createDbClient(createD1Facade(sqlite));
	await db.insert(organizations).values([
		{ id: "team", name: "Fictional team", slug: "fictional" },
		{ id: "other-team", name: "Other team", slug: "other" },
	]);
	await db.insert(organizationMembers).values([
		{
			id: "seat",
			organizationId: "team",
			userId: "juniper",
			descopeUserId: "juniper-provider",
			email: "juniper@example.test",
			name: "Juniper",
			kind: "browser_agent",
			representedUserId: "river",
			role: "member",
			status: "active",
			customPermissions: ["team:manage", "os:approve"],
			...overrides.seat,
		},
		{
			id: "owner",
			organizationId: "team",
			userId: "river",
			descopeUserId: "river-provider",
			email: "river@example.test",
			name: "River",
			kind: "human",
			role: "owner",
			status: "active",
			...overrides.owner,
		},
	]);
	const context = {
		db,
		authType: "user",
		userId: "juniper",
		organizationId: "team",
		userRole: "member",
		user: {
			sub: "juniper-provider",
			roles: ["admin"],
			permissions: ["team:manage", "os:approve"],
		},
		headers: new Headers(),
		env: {},
		url: new URL("https://api.example.test/rpc/test"),
	} as BaseContext;
	return { db, sqlite, context };
}

describe("browser agent seats", () => {
	it.each([
		{ organizationId: "other-team" },
		{ subject: "another-provider" },
		{ userId: "another-user" },
		{ status: "deactivated" },
	])(
		"ignores a mismatched human membership (%j) and binds the live seat",
		async (mismatch) => {
			const { context } = await fixture();
			context.organizationMembership = {
				organizationId: "team",
				subject: "juniper-provider",
				descopeUserId: "juniper-provider",
				userId: "juniper",
				status: "active",
				role: "owner",
				kind: "human",
				...mismatch,
			};
			await bindBrowserAgentSeat(context);
			expect(context.browserAgentSeat?.userId).toBe("juniper");
		},
	);

	it.each([
		{ seat: { userId: null } },
		{ seat: { userId: "different-user" } },
		{ seat: { role: "admin" } },
		{ seat: { role: "owner" } },
		{ seat: { representedUserId: "missing" } },
		{ seat: { representedUserId: "juniper" } },
		{ owner: { status: "deactivated" } },
		{ owner: { kind: "external_agent" } },
		{ owner: { organizationId: "other-team" } },
	] as const)("rejects an invalid seat or owner: %j", async (overrides) => {
		const { context } = await fixture(overrides);
		await expect(bindBrowserAgentSeat(context)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
	it.each([
		["team", withPermission("team:manage")],
		["approval", AUTHZ.osApprove],
	] as const)(
		"denies %s management before the handler runs",
		async (_, guard) => {
			const { context } = await fixture();
			context.userPermissionOverrides = ["team:manage", "os:approve"];
			await bindBrowserAgentSeat(context);
			const handler = vi.fn();
			const procedure = os
				.$context<BaseContext>()
				.use(withAuth)
				.use(guard)
				.handler(handler);
			await expect(
				call(procedure, undefined, { context }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(handler).not.toHaveBeenCalled();
		},
	);
	it("binds its own identity for member access, Home and workspace creation", async () => {
		const { context } = await fixture();
		await bindBrowserAgentSeat(context);
		expect(context.browserAgentSeat).toMatchObject({
			userId: "juniper",
			representedUserId: "river",
			displayName: "Juniper",
		});
		expect(userHoldsPermission(context, "os:author")).toBe(true);
		expect(defaultHomeConversationIdForCaller(context)).toBe(
			"home:agent:browser-juniper",
		);
		expect(resolveCreator(context)).toEqual({
			kind: "external_agent",
			id: "juniper",
		});
	});

	it("persists agent comments, activity, audit and Home authors without accepting caller attribution", async () => {
		const { db, sqlite, context } = await fixture();
		await bindBrowserAgentSeat(context);
		await db.insert(workItems).values({
			id: "work",
			orgId: "team",
			title: "Fictional work",
			admissionSpecRevision: "test",
			createdAt: now,
		});
		const author = await verifiedWorkItemCommentAuthor(context, "team", {
			browserAgentSeat: { representedUserId: "forged-owner" },
		});
		const comment = await addWorkItemComment(db, {
			id: "comment",
			orgId: "team",
			workItemId: "work",
			authorType: author.authorType,
			authorId: author.authorId,
			body: "Progress",
			metadata: toJsonRecord(author.metadata!),
			recordActivity: true,
			createdAt: now,
		});
		expect(comment).toMatchObject({
			authorType: "external_agent",
			authorId: "juniper",
			metadata: { browserAgentSeat: { representedUserId: "river" } },
		});
		const activity = sqlite
			.prepare("SELECT actor_type, actor_id, payload FROM work_events")
			.get();
		expect(activity).toMatchObject({
			actor_type: "external_agent",
			actor_id: "juniper",
		});
		expect(
			JSON.parse(activity!.payload as string).browserAgentSeat
				.representedUserId,
		).toBe("river");
		const actor = auditActor(context);
		await emitAuditEvent(db, {
			organizationId: "team",
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "output.updated",
			resourceType: "output",
			metadata: actor.actorMetadata,
		});
		const audit = sqlite
			.prepare("SELECT actor_type, actor_id, metadata FROM audit_events")
			.get();
		expect(audit).toMatchObject({
			actor_type: "external_agent",
			actor_id: "juniper",
		});
		expect(
			JSON.parse(audit!.metadata as string).browserAgentSeat.representedUserId,
		).toBe("river");
		const event = await insertKernelRuntimeEvent(context, {
			organizationId: "team",
			conversationId: "home:seat",
			kind: "message.received",
			messageId: "message",
			payload: {
				role: "user",
				content: "Hello",
				origin: "human",
				author: { id: "forged-owner" },
			},
			createdAt: now,
		});
		expect(event.payload).toMatchObject({
			origin: "agent",
			author: {
				id: "juniper",
				type: "external_agent",
				browserAgentSeat: { representedUserId: "river" },
			},
		});
		const message = normalizeHomeMessage(event, new Map());
		expect(message.metadata?.author).toEqual(event.payload?.author);
		expect(
			sqlite.prepare("SELECT origin FROM kernel_conversations").get(),
		).toMatchObject({ origin: "agent" });
	});

	it("denies a previously authenticated session on the next request after deactivation", async () => {
		const { db, context } = await fixture();
		await bindBrowserAgentSeat({ ...context });
		await suspendBrowserAgentSeat(db, {
			organizationId: "team",
			memberId: "seat",
			actorUserId: "river",
		});
		await expect(bindBrowserAgentSeat({ ...context })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("keeps a human login human and cannot select a seat with request headers", async () => {
		const { context } = await fixture();
		context.userId = "river";
		context.user!.sub = "river-provider";
		context.headers.set("X-Tedix-Browser-Agent", "juniper");
		await bindBrowserAgentSeat(context);
		expect(context.browserAgentSeat).toBeUndefined();
		expect(auditActor(context)).toMatchObject({
			actorType: "user",
			actorId: "river",
		});
	});

	it("preserves a legacy agent display label without changing its admin access or interpreting its provider owner id", async () => {
		const { context } = await fixture({
			seat: {
				kind: "external_agent",
				role: "admin",
				representedUserId: "river-provider",
			},
		});
		context.userRole = "admin";
		await bindBrowserAgentSeat(context);
		expect(context.browserAgentSeat).toBeUndefined();
		expect(userHoldsPermission(context, "os:approve")).toBe(true);
		expect(auditActor(context)).toMatchObject({
			actorType: "user",
			actorId: "juniper",
		});
	});
});
