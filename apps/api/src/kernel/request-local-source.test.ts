import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../test/core-postgres";
import { kernelRequests } from "@tedix/db/schema/kernel-requests";
import { agentSessionRequests } from "@tedix/db/schema/agent-session-requests";
import { workItems } from "@tedix/db/schema/work-items";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { recordAgentSessionRequests } from "@tedix/db/queries/agent-session-requests";
import { getKernelRequest } from "@tedix/db/queries/kernel-requests/requests";
import type { BaseContext } from "../rpc/orpc";
import { updateRequestProcedure } from "../rpc/routers/work-agent-session-events";
import {
	captureLocalKernelRequests,
	bindLocalKernelRequest,
} from "./request-local-source";
vi.mock("@tedix/db/queries/kernel-runtime-support", () => ({
	getActivePolicyPackDefinition: async () => ({
		kernelRequestCoordinator: {
			version: 1,
			enabled: true,
			nextOwner: "kernel-example",
			retryMs: 1000,
			probeTimeoutMs: 1000,
			maxProbeAttempts: 3,
			runBudgetMs: 1000,
			repositoryTargets: [],
		},
	}),
}));
const now = "2026-10-17T10:00:00.000Z";
const owner = { organizationId: "org-example", userId: "user-ada" };
const projectId = "00000000-0000-4000-8000-000000000001";
const workItemId = "00000000-0000-4000-8000-000000000011";
const session = {
	...owner,
	harness: "codex" as const,
	sessionKey: "session-one",
	sourceAt: now,
};
async function fixture(workProjectId = projectId) {
	const { db, engine } = await migratedCoreFixture();
	await engine.query(
		"INSERT INTO organizations (id, name, slug) VALUES ($1, 'Example', 'example')",
		[owner.organizationId],
	);
	await engine.query(
		`INSERT INTO projects (id, org_id, key, name, created_at)
		 SELECT id, $2, 'FIX' || n, 'Fixture project', $3
		 FROM unnest($1::text[]) WITH ORDINALITY AS ids (id, n)`,
		[[...new Set([projectId, workProjectId])], owner.organizationId, now],
	);
	const context = {
		...owner,
		db,
		env: {},
		headers: new Headers(),
		authType: "user",
		user: { sub: owner.userId },
	} as BaseContext;
	await db.insert(organizationMembers).values({
		id: "member-one",
		organizationId: owner.organizationId,
		descopeUserId: owner.userId,
		email: "ada@example.com",
		status: "active",
	});
	const [recorded] = await recordAgentSessionRequests(db, {
		...session,
		repository: "example/product",
		sourceKey: "event-one",
		requests: [{ kind: "request", text: "Private original source text" }],
		now,
	});
	const source = (
		await db
			.update(agentSessionRequests)
			.set({ projectId, updatedAt: now })
			.where(eq(agentSessionRequests.id, recorded!.id))
			.returning()
	)[0]!;
	await db.insert(workItems).values({
		id: workItemId,
		orgId: owner.organizationId,
		projectId: workProjectId,
		title: "Authorized brief",
		disposition: "completed",
		admissionSpecRevision: "test",
		createdAt: now,
	});
	return { context, db, source };
}
describe("private local request adapter", () => {
	it("captures for a canonical owner whose provider subject differs", async () => {
		const { context, db } = await fixture();
		context.userId = owner.userId;
		context.user = { sub: "provider-subject-ada" };
		await captureLocalKernelRequests(context, session);
		expect(await db.select().from(kernelRequests)).toHaveLength(1);
		await expect(
			captureLocalKernelRequests(context, {
				...session,
				userId: "provider-subject-ada",
			}),
		).rejects.toThrow("owner mismatch");
	});

	it("replays source capture without copying private text or exposing it to another owner", async () => {
		const { context, db, source } = await fixture();
		await captureLocalKernelRequests(context, session);
		await captureLocalKernelRequests(context, session);
		const rows = await db.select().from(kernelRequests);
		expect(rows).toHaveLength(1);
		expect(JSON.stringify(rows)).not.toContain(source.text);
		expect(
			await getKernelRequest(db, {
				organizationId: owner.organizationId,
				ownerUserId: "user-other",
				id: `agent:${source.id}`,
			}),
		).toBeUndefined();
		await expect(
			captureLocalKernelRequests(context, { ...session, userId: "user-other" }),
		).rejects.toThrow("owner mismatch");
	});
	it("returns FORBIDDEN for cross-owner binding", async () => {
		const { context, source } = await fixture();
		await expect(
			bindLocalKernelRequest(
				context,
				{ ...source, userId: "user-other" },
				workItemId,
				[],
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("returns BAD_REQUEST from updateRequest for Work in another project", async () => {
		const { context, source } = await fixture(
			"00000000-0000-4000-8000-000000000002",
		);
		await expect(
			call(
				updateRequestProcedure,
				{ id: source.id, status: source.status, workItemId },
				{ context },
			),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message:
				"Request and Work must share the same organization and filed project",
		});
	});

	it("returns CONFLICT from updateRequest when another Work owns the binding", async () => {
		const { context, db, source } = await fixture();
		const otherWorkItemId = "00000000-0000-4000-8000-000000000012";
		await db.insert(workItems).values({
			id: otherWorkItemId,
			orgId: owner.organizationId,
			projectId,
			title: "Another brief",
			disposition: "completed",
			admissionSpecRevision: "test",
			createdAt: now,
		});
		const update = { id: source.id, status: source.status };
		await call(updateRequestProcedure, { ...update, workItemId }, { context });
		await expect(
			call(
				updateRequestProcedure,
				{ ...update, workItemId: otherWorkItemId },
				{ context },
			),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "Request already belongs to another canonical Work",
		});
	});
});
