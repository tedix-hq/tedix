import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../test/core-postgres";
import { projects } from "@tedix/db/schema/projects";
import { workItems } from "@tedix/db/schema/work-items";
import { workAgentSessions } from "@tedix/db/schema/work-agent-sessions";
import {
	listAgentSessionRequests,
	recordAgentSessionRequests,
} from "@tedix/db/queries/agent-session-requests";
import { listRequestFilings } from "@tedix/db/queries/request-filings/events";
import { recordRequestFiling } from "@tedix/db/queries/request-filings/record";
import { nextRequestFilingRetryAt } from "@tedix/db/queries/request-filings/unfiled";
import { REQUEST_FILING_POLICY } from "@tedix/api-contract/schemas/request-filing-policy";
import type { LedgerModel } from "./agent-session-ledger-model";
import { autoFileRequests } from "./request-auto-filing";
import { RequestFilingUnavailable } from "./request-filing-errors";

const owner = { organizationId: "org-example", userId: "user-ada" };
const now = "2026-10-10T10:00:00.000Z";
const session = { harness: "codex", sessionKey: "session-example" } as const;
const choice = {
	projectId: "project-docs",
	confidence: REQUEST_FILING_POLICY.autoApplyConfidence,
	actionable: true,
};

async function fixture() {
	const { db, engine } = await migratedCoreFixture();
	await engine.query(
		"INSERT INTO organizations (id, name, slug) VALUES ($1, 'Example', 'example'), ('org-other', 'Other', 'other')",
		[owner.organizationId],
	);
	await db.insert(projects).values({
		id: choice.projectId,
		orgId: owner.organizationId,
		key: "DOCS",
		name: "Documentation",
		createdAt: now,
	});
	async function capture(sourceKey: string, text: string, sourceAt = now) {
		const [request] = await recordAgentSessionRequests(db, {
			...owner,
			...session,
			sourceKey,
			sourceAt,
			now: sourceAt,
			requests: [{ kind: "request", text }],
		});
		return request!;
	}
	const row = await capture("prompt-example", "Improve installation guides");
	const chooseProject = vi.fn<NonNullable<LedgerModel["chooseProject"]>>(
		async () => choice,
	);
	const model = Object.assign(
		vi.fn(async () => "invalid JSON"),
		{
			chooseProject,
		},
	);
	return {
		db,
		row,
		capture,
		model,
		run: (at = now) => autoFileRequests(db, model, { ...owner, now: at }),
	};
}

describe("automatic filing", () => {
	it("creates only one filing and proposed Work across passes at the confidence threshold", async () => {
		const { db, row, run } = await fixture();
		await run();
		await run();

		expect(await listRequestFilings(db, owner)).toMatchObject([
			{ targetId: row.id, metadata: { projectId: choice.projectId } },
		]);
		expect(await db.select().from(workItems)).toMatchObject([
			{
				sourceIntentId: `request-filing:${row.id}`,
				projectId: choice.projectId,
				disposition: "proposed",
				accountableOwnerType: "user",
				accountableOwnerId: owner.userId,
			},
		]);
	});

	it("leaves a below-threshold match for review without proposing Work", async () => {
		const { db, model, run } = await fixture();
		model.chooseProject.mockResolvedValue({
			...choice,
			confidence: REQUEST_FILING_POLICY.autoApplyConfidence - 0.01,
		});
		await run();

		expect(await listRequestFilings(db, owner)).toMatchObject([
			{ metadata: { pending: true, projectId: null } },
		]);
		expect(await db.select().from(workItems)).toHaveLength(0);
	});

	it("defers a timeout without blocking other requests and retries when due", async () => {
		const { db, row, model, capture, run } = await fixture();
		model.chooseProject.mockRejectedValueOnce(
			new RequestFilingUnavailable(
				"Request filing choice unavailable",
				"aborted_or_timeout",
			),
		);
		const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(now));
		try {
			await run();
		} finally {
			clock.mockRestore();
		}
		const retryAt = "2026-10-10T10:05:00.000Z";
		expect(await nextRequestFilingRetryAt(db, owner, now)).toBe(retryAt);
		const other = await capture("next-prompt", "Write the quickstart");

		await run("2026-10-10T10:04:59.999Z");
		expect(await listRequestFilings(db, owner)).toMatchObject([
			{ targetId: other.id, metadata: { projectId: choice.projectId } },
		]);

		await run(retryAt);
		expect(await listAgentSessionRequests(db, owner)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: row.id,
					projectId: choice.projectId,
					filingRetryAt: null,
				}),
			]),
		);
	});

	it("records a malformed brief as pending once and continues filing the batch", async () => {
		const { db, row, model, capture, run } = await fixture();
		const malformed = await capture(
			"newer-prompt",
			"Propose a new container",
			"2026-10-10T10:01:00.000Z",
		);
		model.chooseProject.mockImplementation(async ({ context }) =>
			JSON.parse(context).request.text === malformed.text
				? { ...choice, projectId: "NONE" }
				: choice,
		);

		await run();
		expect(await db.select().from(workItems)).toMatchObject([
			{ sourceIntentId: `request-filing:${row.id}` },
		]);
		await run();
		expect(model).toHaveBeenCalledOnce();
		expect(await listRequestFilings(db, owner)).toContainEqual(
			expect.objectContaining({
				targetId: malformed.id,
				metadata: expect.objectContaining({ pending: true, projectId: null }),
			}),
		);
	});

	it("recovers previously filed Work at the project cap without filing new requests", async () => {
		const { db, row, model, capture, run } = await fixture();
		for (let index = 0; index < 200; index++) {
			await db.insert(projects).values({
				id: `project-${index}`,
				orgId: owner.organizationId,
				key: `P${index}`,
				name: `Project ${index}`,
				createdAt: now,
			});
		}
		await recordRequestFiling(db, {
			...owner,
			...choice,
			row,
			by: "auto",
			reason: "Matches the installation brief",
			now,
		});
		await capture("next-prompt", "Update the API guide");

		expect(await run()).toMatchObject({ inventoryTruncated: true });
		expect(model.chooseProject).not.toHaveBeenCalled();
		expect(await db.select().from(workItems)).toMatchObject([
			{
				projectId: choice.projectId,
				sourceIntentId: `request-filing:${row.id}`,
			},
		]);
	});

	it.each([owner.userId, "user-grace"])(
		"limits project and session context when the matching session belongs to %s",
		async (userId) => {
			const { db, model, run } = await fixture();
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
				...session,
				id: "session",
				organizationId: owner.organizationId,
				userId,
				projectId: choice.projectId,
				label: "Installation",
				state: "working",
				stateSince: now,
				lastEventAt: now,
			});
			model.chooseProject.mockResolvedValue({
				...choice,
				projectId: "foreign-project",
			});
			await run();

			const [{ projectIds, context }] = model.chooseProject.mock.calls[0]!;
			expect(projectIds).toEqual([choice.projectId]);
			const input = JSON.parse(context);
			expect(input.projects.map(([id]: [string]) => id)).toEqual([
				choice.projectId,
			]);
			expect(input.sourceSession).toEqual(
				userId === owner.userId
					? expect.objectContaining({ projectId: choice.projectId })
					: null,
			);
			expect(await listRequestFilings(db, owner)).toMatchObject([
				{ metadata: { pending: true, projectId: null } },
			]);
		},
	);

	it.each([
		["matching", owner.organizationId, choice.projectId, "existing"],
		["unprojected", owner.organizationId, null, "existing"],
		["foreign", "org-other", "foreign-project", null],
		["conflicting", owner.organizationId, "other-project", null],
	])(
		"handles a %s Work suggestion without duplicating it",
		async (_, orgId, projectId, workItemId) => {
			const { db, model, run } = await fixture();
			if (projectId && projectId !== choice.projectId)
				await db.insert(projects).values({
					id: projectId,
					orgId,
					key: "OTHER",
					name: "Other project",
					createdAt: now,
				});
			await db.insert(workItems).values({
				id: "existing",
				admissionSpecRevision: "test",
				orgId,
				title: "Installation",
				projectId,
				disposition: "accepted",
				createdAt: now,
			});
			model.chooseProject.mockResolvedValue({
				...choice,
				workItemId: "existing",
			});
			await run();

			expect(await listRequestFilings(db, owner)).toMatchObject([
				{
					metadata: {
						workItemId,
						projectId: workItemId ? choice.projectId : null,
					},
				},
			]);
			expect(await db.select().from(workItems)).toMatchObject([
				{ id: "existing", projectId },
			]);
		},
	);

	it("moves and undoes proposed Work with its filing but leaves accepted Work in place", async () => {
		const { db, run } = await fixture();
		await db.insert(projects).values({
			id: "project-tools",
			orgId: owner.organizationId,
			key: "TOOLS",
			name: "Developer tools",
			createdAt: now,
		});
		async function correct(projectId: string | null, at: string) {
			const [row] = await listAgentSessionRequests(db, owner);
			await recordRequestFiling(db, {
				...owner,
				row: row!,
				projectId,
				by: "correction",
				confidence: 1,
				reason: "Correct the filing",
				now: at,
			});
		}
		await run();
		const [work] = await db.select().from(workItems);
		const readWork = () =>
			db.select().from(workItems).where(eq(workItems.id, work!.id));

		await correct("project-tools", "2026-10-10T10:01:00.000Z");
		expect(await readWork()).toMatchObject([{ projectId: "project-tools" }]);
		await correct(null, "2026-10-10T10:02:00.000Z");
		expect(await readWork()).toMatchObject([{ projectId: null }]);

		await run("2026-10-10T10:03:00.000Z");
		await db
			.update(workItems)
			.set({ disposition: "accepted" })
			.where(eq(workItems.id, work!.id));
		await correct("project-tools", "2026-10-10T10:04:00.000Z");
		expect(await readWork()).toMatchObject([{ projectId: choice.projectId }]);
	});
});
