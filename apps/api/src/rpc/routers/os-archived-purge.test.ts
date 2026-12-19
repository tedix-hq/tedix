import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import * as providerInstallations from "@tedix/db/queries/provider-installations";
import { auditDeliveryOutbox } from "@tedix/db/schema/audit-events";
import { chatDispatchIdempotency } from "@tedix/db/schema/chat-dispatch-idempotency";
import { kernelConversations } from "@tedix/db/schema/kernel-conversations";
import {
	kernelHomeApprovalMirrors,
	kernelWakeQueue,
} from "@tedix/db/schema/kernel-child-run-coordination";
import { kernelRuntimeEvents } from "@tedix/db/schema/runtime-event-ledgers";
import { kernelRuntimeRuns } from "@tedix/db/schema/kernel-runtime-runs";
import { kernelToolResults } from "@tedix/db/schema/kernel-tool-results";
import {
	kernelConversationArtifactPins,
	kernelConversationCapabilities,
	kernelConversationSessionPolicies,
} from "@tedix/db/schema";
import { harnessSubjectTraceBundles } from "@tedix/db/schema/harness-trace-bundles";
import { osShareLinks } from "@tedix/db/schema/os-shares";
import { osWorkspaces } from "@tedix/db/schema/os-workspaces";
import { osOutputs } from "@tedix/db/tenant-store/outputs-schema";
import { runtimeSubmissions } from "@tedix/db/schema/runtime-submissions";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { purgeArchivedOsItems } from "../../services/os-archived-purge";
import { osWorkspacesContractRouter } from "./os-workspaces";
import {
	apiKeyContext,
	createEnv,
	userContext,
} from "./__tests__/os-workspaces-env";

import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
const ADMIN = ["settings:manage", "tedis:update"];

function setup() {
	let store!: ReturnType<typeof workspaceOutputFixture>;
	const env = createEnv(
		[
			kernelRuntimeEvents,
			kernelToolResults,
			kernelConversationArtifactPins,
			kernelConversationCapabilities,
			kernelConversationSessionPolicies,
			kernelHomeApprovalMirrors,
			kernelWakeQueue,
			chatDispatchIdempotency,
			runtimeSubmissions,
			harnessSubjectTraceBundles,
		],
		(sqlite) => {
			store = workspaceOutputFixture(sqlite, {
				uninitialized: true,
				coreSchemaExists: true,
			});
			return store;
		},
	);
	const adminContext = () =>
		userContext({ env, organizationId: "org-1", permissions: ADMIN });
	return {
		env,
		store,
		db: createDbClient(env.DB),
		adminContext,
		admin: createRouterClient(osWorkspacesContractRouter, {
			context: adminContext(),
		}),
		osOnlyAdmin: createRouterClient(osWorkspacesContractRouter, {
			context: userContext({ env, organizationId: "org-1" }),
		}),
		org2: createRouterClient(osWorkspacesContractRouter, {
			context: userContext({
				env,
				organizationId: "org-2",
				permissions: ADMIN,
			}),
		}),
		machineAgent: createRouterClient(osWorkspacesContractRouter, {
			context: {
				...apiKeyContext({ env, organizationId: "org-1" }),
				externalAgentSessionId: "codex:session-1",
				externalAgentPrincipalId: "external-agent-1",
			},
		}),
	};
}

type Setup = ReturnType<typeof setup>;

async function seedConversation(
	t: Setup,
	conversationId: string,
	fields: Partial<typeof kernelConversations.$inferInsert> = {},
) {
	await t.db.insert(kernelConversations).values({
		id: `org-1:${conversationId}`,
		organizationId: "org-1",
		conversationId,
		title: `Chat ${conversationId}`,
		lastMessageAt: "2026-10-01T00:00:00.000Z",
		messageCount: 2,
		createdAt: "2026-10-01T00:00:00.000Z",
		updatedAt: "2026-10-01T00:00:00.000Z",
		...fields,
	});
	await t.db.insert(kernelRuntimeEvents).values({
		id: `event:${conversationId}`,
		organizationId: "org-1",
		kind: "message.received",
		conversationId,
		payload: { text: "hello" },
		createdAt: "2026-10-01T00:00:00.000Z",
	});
}

async function conversationRow(t: Setup, conversationId: string) {
	const [row] = await t.db
		.select()
		.from(kernelConversations)
		.where(eq(kernelConversations.id, `org-1:${conversationId}`));
	return row;
}

async function conversationsWithEvents(t: Setup) {
	const rows = await t.db
		.select({ conversationId: kernelRuntimeEvents.conversationId })
		.from(kernelRuntimeEvents);
	return rows.map((row) => row.conversationId).sort();
}

async function archivedWorkspace(t: Setup, name: string) {
	const { workspace } = await t.admin.workspaces.create({ name });
	await t.admin.workspaces.archive({ workspaceId: workspace.id });
	return workspace;
}

async function archivedOutput(t: Setup, title: string, workspaceId: string) {
	const { output } = await t.admin.outputs.create({
		kind: "document",
		title,
		workspaceId,
	});
	await t.admin.outputs.archive({ outputId: output.id });
	return output;
}

async function shareLink(
	t: Setup,
	resourceType: "workspace" | "output",
	resourceId: string,
	revokedAt: string | null = null,
) {
	await t.db.insert(osShareLinks).values({
		id: `share-${resourceId}-${revokedAt ? "revoked" : "live"}`,
		organizationId: "org-1",
		resourceType,
		resourceId,
		tokenHash: `hash-${resourceId}-${revokedAt}`,
		createdByKind: "user",
		createdById: "user-1",
		revokedAt,
	});
}

describe("purge_archived_os_items", () => {
	let t: Setup;
	beforeEach(() => {
		t = setup();
	});

	it.each(["previewArchivedCleanup", "purgeArchived"] as const)(
		"%s reports eligible items without deleting by default",
		async (procedure) => {
			const workspace = await archivedWorkspace(t, "Old project");
			const output = await archivedOutput(t, "Old notes", workspace.id);
			const archivedAt = "2026-10-02T00:00:00.000Z";
			await seedConversation(t, "chat-archived", { archivedAt });

			const result = await t.admin.workspaces[procedure]({
				kinds: ["workspaces", "outputs", "conversations"],
			});

			expect(result).toMatchObject({
				dryRun: true,
				workspaces: { eligible: 1, sampleIds: [workspace.id] },
				outputs: { eligible: 1, sampleIds: [output.id] },
				conversations: { eligible: 1, sampleIds: ["chat-archived"] },
			});
			expect(await t.db.select().from(osWorkspaces)).toHaveLength(1);
			expect(await t.store.tenant.select().from(osOutputs)).toHaveLength(1);
			expect(await conversationRow(t, "chat-archived")).toMatchObject({
				archivedAt,
				deletedAt: null,
			});
			expect(await conversationsWithEvents(t)).toEqual(["chat-archived"]);
		},
	);

	it("deletes archived workspaces and outputs but keeps active, shared and reviewed ones", async () => {
		const active = await t.admin.workspaces.create({ name: "Active" });
		const activeOutput = await t.admin.outputs.create({
			kind: "document",
			title: "Live doc",
			workspaceId: active.workspace.id,
		});
		const gone = await archivedWorkspace(t, "Gone");
		const shared = await archivedWorkspace(t, "Shared");
		await shareLink(t, "workspace", shared.id);
		const onceShared = await archivedWorkspace(t, "Once shared");
		await shareLink(t, "workspace", onceShared.id, "2026-10-01T00:00:00Z");

		const reviewed = await t.admin.workspaces.create({ name: "Reviewed" });
		const reviewedOutput = await t.admin.outputs.create({
			workspaceId: reviewed.workspace.id,
			kind: "document",
			title: "Reviewed draft",
			content: { kind: "document", blocks: [] },
		});
		await t.machineAgent.collaboration.create({
			workspaceId: reviewed.workspace.id,
			documentType: "output",
			documentId: reviewedOutput.output.id,
			sourceKind: "agent_session",
			sourceId: "codex:session-1",
			content: { kind: "document", blocks: [] },
		});
		await t.admin.outputs.archive({
			outputId: reviewedOutput.output.id,
			acknowledgeDependents: ["proposals:open"],
		});
		await t.admin.workspaces.archive({
			workspaceId: reviewed.workspace.id,
			acknowledgeDependents: ["proposals:open"],
		});

		await archivedOutput(t, "Plain", active.workspace.id);
		const sharedOutput = await archivedOutput(
			t,
			"Shared file",
			active.workspace.id,
		);
		await shareLink(t, "output", sharedOutput.id);
		const otherOrg = await t.org2.workspaces.create({ name: "Elsewhere" });
		await t.org2.workspaces.archive({ workspaceId: otherOrg.workspace.id });

		const result = await t.admin.workspaces.purgeArchived({
			kinds: ["workspaces", "outputs"],
			dryRun: false,
		});

		for (const tally of [result.workspaces, result.outputs]) {
			expect(tally?.skippedByReason).toEqual({
				active_share_links: 1,
				collaboration_history: 1,
			});
		}
		const workspaceIds = (await t.db.select().from(osWorkspaces)).map(
			(row) => row.id,
		);
		expect(workspaceIds.sort()).toEqual(
			[
				active.workspace.id,
				shared.id,
				reviewed.workspace.id,
				otherOrg.workspace.id,
			].sort(),
		);
		const outputIds = (await t.store.tenant.select().from(osOutputs)).map(
			(row) => row.id,
		);
		expect(outputIds.sort()).toEqual(
			[
				activeOutput.output.id,
				sharedOutput.id,
				reviewedOutput.output.id,
			].sort(),
		);

		const receipts = await t.db
			.select()
			.from(auditDeliveryOutbox)
			.where(eq(auditDeliveryOutbox.resourceId, gone.id));
		expect(receipts.map((row) => row.action)).toContain("os.workspace.deleted");
		const summary = await t.db
			.select()
			.from(auditDeliveryOutbox)
			.where(eq(auditDeliveryOutbox.resourceId, result.purgeId));
		expect(summary.map((row) => row.action)).toEqual([
			"os.archived_items.purged",
		]);
	});

	it("audits all workspaces deleted before a later candidate check throws", async () => {
		const [first, second, last] = (
			await Promise.all(
				["First", "Second", "Last"].map((name) => archivedWorkspace(t, name)),
			)
		)
			.map((workspace) => workspace.id)
			.sort();
		const failure = new Error("Provider installation check failed");
		const check = vi
			.spyOn(providerInstallations, "hasProviderInstallationForWorkspace")
			.mockImplementation(async (_db, { workspaceId }) => {
				if (workspaceId === last) throw failure;
				return false;
			});
		try {
			await expect(
				purgeArchivedOsItems(
					t.adminContext(),
					{ kinds: ["workspaces"], dryRun: false },
					{ workspacePreferenceNamespace: "test", now: () => 0 },
				),
			).rejects.toBe(failure);
		} finally {
			check.mockRestore();
		}

		const workspaces = await t.db
			.select({ id: osWorkspaces.id })
			.from(osWorkspaces);
		expect(workspaces.map(({ id }) => id)).toEqual([last]);
		const receipts = await t.db
			.select({ resourceId: auditDeliveryOutbox.resourceId })
			.from(auditDeliveryOutbox)
			.where(eq(auditDeliveryOutbox.action, "os.workspace.deleted"));
		expect(receipts.map(({ resourceId }) => resourceId).sort()).toEqual([
			first,
			second,
		]);
	});

	it("purges archived conversations and leaves pinned, running and active ones", async () => {
		await seedConversation(t, "chat-archived", {
			archivedAt: "2026-10-02T00:00:00.000Z",
		});
		await seedConversation(t, "chat-soft-deleted", {
			deletedAt: "2026-10-02T00:00:00.000Z",
		});
		await seedConversation(t, "chat-pinned", {
			archivedAt: "2026-10-02T00:00:00.000Z",
			pinnedAt: "2026-10-03T00:00:00.000Z",
		});
		await seedConversation(t, "chat-running", {
			archivedAt: "2026-10-02T00:00:00.000Z",
		});
		await t.db.insert(kernelRuntimeRuns).values({
			id: "run-live",
			organizationId: "org-1",
			conversationId: "chat-running",
			status: "running",
			createdAt: "2026-10-04",
			updatedAt: "2026-10-04",
		});
		await seedConversation(t, "chat-active");
		await seedConversation(t, "chat-recent", {
			archivedAt: "2026-11-05T00:00:00.000Z",
		});

		const result = await t.admin.workspaces.purgeArchived({
			kinds: ["conversations"],
			archivedBefore: "2026-11-01T00:00:00Z",
			dryRun: false,
		});

		expect(result.conversations?.skippedByReason).toEqual({
			pinned: 1,
			active_run: 1,
		});
		for (const purged of ["chat-archived", "chat-soft-deleted"]) {
			expect(await conversationRow(t, purged)).toMatchObject({
				title: null,
				messageCount: 0,
				archivedAt: null,
				deletedAt: expect.any(String),
			});
		}
		expect(await conversationsWithEvents(t)).toEqual([
			"chat-active",
			"chat-pinned",
			"chat-recent",
			"chat-running",
		]);

		// A purged tombstone is not a candidate again.
		const again = await t.admin.workspaces.purgeArchived({
			kinds: ["conversations"],
			archivedBefore: "2026-11-01T00:00:00Z",
		});
		expect(again.conversations).toMatchObject({ examined: 2, eligible: 0 });
		const receipts = await t.db
			.select()
			.from(auditDeliveryOutbox)
			.where(eq(auditDeliveryOutbox.action, "kernel.conversation.deleted"));
		expect(receipts.map((row) => row.resourceId).sort()).toEqual([
			"chat-archived",
			"chat-soft-deleted",
		]);
	});

	it("refuses conversations without the right to manage tedis", async () => {
		await expect(
			t.osOnlyAdmin.workspaces.purgeArchived({ kinds: ["conversations"] }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("stops at the work budget and resumes after the reported cursor", async () => {
		const archivedAt = "2026-10-02T00:00:00.000Z";
		const chatCount = 45;
		for (let index = 0; index < chatCount; index++) {
			await seedConversation(t, `chat-${String(index).padStart(2, "0")}`, {
				archivedAt,
			});
		}
		const input = {
			kinds: ["conversations" as const],
			dryRun: false,
		};
		const first = await purgeArchivedOsItems(t.adminContext(), input, {
			workspacePreferenceNamespace: "tedix-os-workspaces:org-1",
			workBudget: 5,
		});
		const pending = (await conversationsWithEvents(t)).length;
		expect(pending).toBeGreaterThan(0);
		expect(pending).toBeLessThan(chatCount);
		expect(first).toMatchObject({
			complete: false,
			stoppedBy: "work_budget",
			conversations: {
				deleted: chatCount - pending,
				remaining: pending,
				nextAfterId: expect.any(String),
			},
		});

		// An eligible chat added behind the cursor must wait for a fresh purge.
		await seedConversation(t, "chat-0", { archivedAt });
		const resumed = await t.admin.workspaces.purgeArchived({
			...input,
			resumeAfter: { conversations: first.conversations?.nextAfterId },
		});
		expect(resumed).toMatchObject({
			complete: true,
			conversations: { deleted: pending },
		});
		expect(await conversationsWithEvents(t)).toEqual(["chat-0"]);
	});

	it.each(["database_busy", "work_budget"] as const)(
		"resumes before unpurged conversations when deletion stops with %s",
		async (stoppedBy) => {
			const archivedAt = "2026-10-02T00:00:00.000Z";
			await seedConversation(t, "chat-0", { archivedAt, pinnedAt: archivedAt });
			await seedConversation(t, "chat-1", { archivedAt });
			await seedConversation(t, "chat-2", { archivedAt });
			if (stoppedBy === "database_busy") {
				vi.spyOn(t.env.DB, "batch").mockRejectedValueOnce(
					new Error("D1_ERROR: database is locked"),
				);
			}
			const input = { kinds: ["conversations" as const], dryRun: false };
			const first = await purgeArchivedOsItems(t.adminContext(), input, {
				workspacePreferenceNamespace: "tedix-os-workspaces:org-1",
				now: () => 0,
				workBudget: stoppedBy === "work_budget" ? 4 : undefined,
			});
			expect(first).toMatchObject({
				complete: false,
				stoppedBy,
				conversations: { deleted: 0, remaining: 2, nextAfterId: "chat-0" },
			});

			const resumed = await t.admin.workspaces.purgeArchived({
				...input,
				resumeAfter: { conversations: first.conversations?.nextAfterId },
			});
			expect(resumed.complete).toBe(true);
			expect(await conversationsWithEvents(t)).toEqual(["chat-0"]);
		},
	);

	it("stops at the time budget before touching anything", async () => {
		await archivedWorkspace(t, "Old");
		let clock = 0;
		const result = await purgeArchivedOsItems(
			t.adminContext(),
			{ kinds: ["workspaces"], dryRun: false },
			{
				workspacePreferenceNamespace: "tedix-os-workspaces:org-1",
				timeBudgetMs: 10,
				now: () => (clock += 20),
			},
		);
		expect(result).toMatchObject({
			complete: false,
			stoppedBy: "time_budget",
			workspaces: { remaining: 1 },
		});
		expect(await t.db.select().from(osWorkspaces)).toHaveLength(1);
	});
});
