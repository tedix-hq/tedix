import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vite-plus/test";
import { createDbQueryClient } from "@tedix/db/query-client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { projects } from "@tedix/db/schema/projects";
import { workEvents, workItems } from "@tedix/db/schema/work-items";
import { workAgentSessions } from "@tedix/db/schema/work-agent-sessions";
import {
	recordAgentSessionRequests,
	listAgentSessionRequests,
} from "@tedix/db/queries/agent-session-requests";
import {
	listRequestFilings,
	recordRequestFiling,
} from "@tedix/db/queries/request-filings";
import { getWorkItemBySourceIntentId } from "@tedix/db/queries/work-items/work-item-reads";
import { autoFileRequests } from "./request-auto-filing";
import type { LedgerModel } from "./agent-session-request-ledger";
const owner = { organizationId: "org-example", userId: "user-ada" };
const now = "2026-10-10T10:00:00.000Z";
const pick = {
	projectId: "project-docs",
	name: "Installation guides",
	brief: "Make installation easier",
	container: "project",
	actionable: true,
	reason: "Matches the installation brief",
};
async function fixture(
	kind:
		| "request"
		| "ask"
		| "idea"
		| "issue"
		| "question"
		| "open_loop" = "request",
	text = "Improve installation guides",
) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const db = createDbQueryClient(createD1Facade(sqlite));
	await db.insert(projects).values({
		id: "project-docs",
		orgId: owner.organizationId,
		key: "DOCS",
		name: "Documentation",
		description: "Installation guides",
		createdAt: now,
	});
	const [row] = await recordAgentSessionRequests(db, {
		...owner,
		harness: "codex",
		sessionKey: "session-example",
		sourceKey: "prompt-example",
		sourceAt: now,
		now,
		repository: "example/app",
		requests: [{ kind, text }],
	});
	const model: LedgerModel = vi.fn(async () => JSON.stringify(pick));
	model.chooseProject = vi.fn(async () => ({
		projectId: "project-docs",
		confidence: 0.9,
		actionable: true,
	}));
	return { db, row: row!, model };
}

describe("automatic filing", () => {
	it("chooses live projects before writing and retries Work idempotently", async () => {
		const { db, row, model } = await fixture();
		await autoFileRequests(db, model, { ...owner, now });
		await autoFileRequests(db, model, { ...owner, now });
		expect(model).not.toHaveBeenCalled();
		expect(model.chooseProject).toHaveBeenCalledOnce();
		expect((await listAgentSessionRequests(db, owner))[0]).toMatchObject({
			projectId: "project-docs",
			status: "open",
		});
		expect(await listRequestFilings(db, owner)).toHaveLength(1);
		expect(
			await getWorkItemBySourceIntentId(db, {
				orgId: owner.organizationId,
				sourceIntentId: `request-filing:${row.id}`,
			}),
		).toMatchObject({
			disposition: "proposed",
			accountableOwnerType: "user",
			accountableOwnerId: owner.userId,
		});
	});
	it("retains captured requests after a foreign project choice", async () => {
		const { db, row, model } = await fixture();
		model.chooseProject = async () => ({
			projectId: "foreign-project",
			confidence: 0.9,
			actionable: true,
		});
		await expect(
			autoFileRequests(db, model, { ...owner, now }),
		).rejects.toThrow();
		expect(await listRequestFilings(db, owner)).toEqual([]);
		expect((await listAgentSessionRequests(db, owner))[0]?.id).toBe(row.id);
	});
	it("exposes only active tenant projects and the ledger owner's context", async () => {
		for (const userId of [owner.userId, "user-grace"]) {
			const { db, model } = await fixture();
			await db.insert(projects).values([
				{
					id: "foreign-project",
					orgId: "org-other",
					key: "OTHER",
					name: "Foreign",
					createdAt: now,
				},
				{
					id: "archived",
					orgId: owner.organizationId,
					key: "OLD",
					name: "Old",
					status: "archived",
					createdAt: now,
				},
			]);
			await db.insert(workAgentSessions).values({
				id: "session",
				organizationId: owner.organizationId,
				userId,
				harness: "codex",
				sessionKey: "session-example",
				projectId: "project-docs",
				label: "Installation",
				state: "working",
				stateSince: now,
				lastEventAt: now,
			});
			model.chooseProject = async ({ context, projectIds }) => {
				expect(projectIds).toEqual(["project-docs"]);
				const input = JSON.parse(context);
				expect(input.sourceSession?.projectId ?? null).toBe(
					userId === owner.userId ? "project-docs" : null,
				);
				return { projectId: "project-docs", confidence: 0.9, actionable: true };
			};
			await autoFileRequests(db, model, { ...owner, now });
		}
	});
	it("reuses matching Work and rejects foreign or conflicting Work", async () => {
		for (const scenario of [
			"matching",
			"unprojected",
			"foreign",
			"conflicting",
		]) {
			const { db, row, model } = await fixture();
			await db.insert(workItems).values({
				id: "existing",
				admissionSpecRevision: "test",
				orgId: scenario === "foreign" ? "org-other" : owner.organizationId,
				title: "Installation",
				projectId:
					scenario === "unprojected"
						? null
						: scenario === "conflicting"
							? "other-project"
							: "project-docs",
				disposition: "accepted",
				createdAt: now,
			});
			model.chooseProject = async () => ({
				projectId: "project-docs",
				confidence: 0.9,
				actionable: true,
				workItemId: "existing",
			});
			if (["foreign", "conflicting"].includes(scenario))
				await expect(
					autoFileRequests(db, model, { ...owner, now }),
				).rejects.toThrow("Unknown filing Work");
			else {
				await autoFileRequests(db, model, { ...owner, now });
				expect(
					(await listRequestFilings(db, owner))[0]?.metadata?.workItemId,
				).toBe("existing");
				expect(
					await getWorkItemBySourceIntentId(db, {
						orgId: owner.organizationId,
						sourceIntentId: `request-filing:${row.id}`,
					}),
				).toBeNull();
			}
		}
	});
});

it("moves and undoes generated proposals with their filing, while accepted Work retains its project", async () => {
	const { db, model } = await fixture();
	await autoFileRequests(db, model, { ...owner, now });
	let [row] = await listAgentSessionRequests(db, owner);
	const sourceIntentId = `request-filing:${row!.id}`;
	await db.insert(projects).values({
		id: "project-tools",
		orgId: owner.organizationId,
		key: "TOOLS",
		name: "Developer tools",
		createdAt: now,
	});
	await recordRequestFiling(db, {
		...owner,
		row: row!,
		projectId: "project-tools",
		by: "correction",
		confidence: 1,
		reason: "Developer tools fits",
		now: "2026-10-10T10:01:00.000Z",
	});
	let work = await getWorkItemBySourceIntentId(db, {
		orgId: owner.organizationId,
		sourceIntentId,
	});
	expect(work?.projectId).toBe("project-tools");
	expect(await db.select().from(workEvents)).toHaveLength(1);
	[row] = await listAgentSessionRequests(db, owner);
	await recordRequestFiling(db, {
		...owner,
		row: row!,
		projectId: null,
		by: "correction",
		confidence: 1,
		reason: "Undo",
		now: "2026-10-10T10:02:00.000Z",
	});
	expect(
		(
			await getWorkItemBySourceIntentId(db, {
				orgId: owner.organizationId,
				sourceIntentId,
			})
		)?.projectId,
	).toBeNull();
	await autoFileRequests(db, model, {
		...owner,
		now: "2026-10-10T10:03:00.000Z",
	});
	work = await getWorkItemBySourceIntentId(db, {
		orgId: owner.organizationId,
		sourceIntentId,
	});
	expect(work?.projectId).toBe("project-docs");
	await db
		.update(workItems)
		.set({ disposition: "accepted" })
		.where(eq(workItems.id, work!.id));
	[row] = await listAgentSessionRequests(db, owner);
	await recordRequestFiling(db, {
		...owner,
		row: row!,
		projectId: "project-tools",
		by: "correction",
		confidence: 1,
		reason: "Move request",
		now: "2026-10-10T10:04:00.000Z",
	});
	expect(
		(
			await getWorkItemBySourceIntentId(db, {
				orgId: owner.organizationId,
				sourceIntentId,
			})
		)?.projectId,
	).toBe("project-docs");
});
