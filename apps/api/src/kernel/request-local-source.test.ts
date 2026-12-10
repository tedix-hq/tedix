import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { kernelRequests } from "@tedix/db/schema/kernel-requests";
import { agentSessionRequests } from "@tedix/db/schema/agent-session-requests";
import { workItems } from "@tedix/db/schema/work-items";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { recordAgentSessionRequests } from "@tedix/db/queries/agent-session-requests";
import { getKernelRequest } from "@tedix/db/queries/kernel-requests";
import type { BaseContext } from "../rpc/orpc";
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
const session = {
	...owner,
	harness: "codex" as const,
	sessionKey: "session-one",
	sourceAt: now,
};
async function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const db = createDbClient(createD1Facade(sqlite));
	const context = {
		db,
		env: {},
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
			.set({ projectId: "project-one", updatedAt: now })
			.where(eq(agentSessionRequests.id, recorded!.id))
			.returning()
	)[0]!;
	await db.insert(workItems).values({
		id: "work-one",
		orgId: owner.organizationId,
		projectId: "project-one",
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
	it("refuses cross-owner and wrong-project binding", async () => {
		const { context, source } = await fixture();
		await expect(
			bindLocalKernelRequest(
				context,
				{ ...source, userId: "user-other" },
				"work-one",
				[],
			),
		).rejects.toThrow("owner mismatch");
		await expect(
			bindLocalKernelRequest(
				context,
				{ ...source, projectId: "project-other" },
				"work-one",
				[],
			),
		).rejects.toThrow("share the same");
	});
});
