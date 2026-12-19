import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vite-plus/test";
import { createDbQueryClient } from "@tedix/db/query-client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { projects } from "@tedix/db/schema/projects";
import { workEvents } from "@tedix/db/schema/work-events";
import { workItems } from "@tedix/db/schema/work-items";
import { workAgentSessions } from "@tedix/db/schema/work-agent-sessions";
import {
	recordAgentSessionRequests,
	listAgentSessionRequests,
} from "@tedix/db/queries/agent-session-requests";
import { listRequestFilings } from "@tedix/db/queries/request-filings/events";
import { recordRequestFiling } from "@tedix/db/queries/request-filings/record";
import { nextRequestFilingRetryAt } from "@tedix/db/queries/request-filings/unfiled";
import { getWorkItemBySourceIntentId } from "@tedix/db/queries/work-items/work-item-reads";
import {
	autoFileRequests,
	RequestFilingUnavailable,
} from "./request-auto-filing";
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
	it("defers a timed-out row across passes while filing other eligible rows", async () => {
		const { db, row, model } = await fixture();
		const choose = vi.mocked(model.chooseProject!);
		choose.mockRejectedValueOnce(
			new RequestFilingUnavailable(
				"Request filing choice unavailable",
				"aborted_or_timeout",
			),
		);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(now));
		try {
			await autoFileRequests(db, model, { ...owner, now });
			expect(await listRequestFilings(db, owner)).toHaveLength(0);
			expect(await nextRequestFilingRetryAt(db, owner, now)).toBe(
				"2026-10-10T10:05:00.000Z",
			);
			await recordAgentSessionRequests(db, {
				...owner,
				harness: "codex",
				sessionKey: "session-example",
				sourceKey: "another-prompt",
				sourceAt: now,
				now,
				requests: [{ kind: "request", text: "Write the quickstart" }],
			});
			await autoFileRequests(db, model, {
				...owner,
				now: "2026-10-10T10:04:59.999Z",
			});
			expect(choose).toHaveBeenCalledTimes(2);
			expect(
				(await listAgentSessionRequests(db, owner)).find(
					(r) => r.id === row.id,
				),
			).toMatchObject({
				projectId: null,
				status: "open",
				filingRetryAt: "2026-10-10T10:05:00.000Z",
			});
			await autoFileRequests(db, model, {
				...owner,
				now: "2026-10-10T10:05:00.000Z",
			});
			expect(choose).toHaveBeenCalledTimes(3);
			expect(
				(await listAgentSessionRequests(db, owner)).find(
					(r) => r.id === row.id,
				),
			).toMatchObject({ projectId: "project-docs", filingRetryAt: null });
			expect(warn).toHaveBeenCalledOnce();
		} finally {
			warn.mockRestore();
			clock.mockRestore();
		}
	});

	it("leaves an invalid model reply pending once, files later requests and sweeps pending Work", async () => {
		const { db, row, model } = await fixture();
		const malformedRequest = "Propose a new container";
		const [malformed] = await recordAgentSessionRequests(db, {
			...owner,
			harness: "codex",
			sessionKey: "session-example",
			sourceKey: "newer-prompt",
			sourceAt: "2026-10-10T10:01:00.000Z",
			now,
			requests: [{ kind: "request", text: malformedRequest }],
		});
		const [previouslyFiled] = await recordAgentSessionRequests(db, {
			...owner,
			harness: "codex",
			sessionKey: "session-example",
			sourceKey: "previously-filed-prompt",
			sourceAt: now,
			now,
			requests: [{ kind: "request", text: "Update the quickstart" }],
		});
		await recordRequestFiling(db, {
			...owner,
			row: previouslyFiled!,
			projectId: "project-docs",
			by: "auto",
			confidence: 0.9,
			reason: "Matches the documentation project",
			actionable: true,
			now,
		});
		const chooseProject = vi.fn<NonNullable<LedgerModel["chooseProject"]>>(
			async ({ context }) => ({
				projectId:
					JSON.parse(context).request.text === malformedRequest
						? "NONE"
						: "project-docs",
				confidence: 0.9,
				actionable: true,
			}),
		);
		model.chooseProject = chooseProject;
		vi.mocked(model).mockResolvedValue("invalid JSON");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const info = vi.spyOn(console, "info").mockImplementation(() => {});
		try {
			expect(await autoFileRequests(db, model, { ...owner, now })).toEqual({
				inventoryTruncated: false,
				failed: 0,
			});
			await autoFileRequests(db, model, { ...owner, now });
			expect(warn).not.toHaveBeenCalled();
			expect(info).toHaveBeenCalledExactlyOnceWith({
				event: "request_auto_filing_row_pending",
				organizationId: owner.organizationId,
				requestId: malformed!.id,
				reason: "Novel container brief was invalid",
			});
		} finally {
			warn.mockRestore();
			info.mockRestore();
		}
		// The refused row is not chosen again on the second pass.
		expect(chooseProject).toHaveBeenCalledTimes(2);
		expect(
			(await listRequestFilings(db, owner)).find(
				({ targetId }) => targetId === malformed!.id,
			)?.metadata,
		).toMatchObject({
			pending: true,
			projectId: null,
			reason: "Left unfiled: Novel container brief was invalid.",
		});
		expect(
			JSON.parse(chooseProject.mock.calls[0]![0].context).request.text,
		).toBe(malformedRequest);
		const requests = await listAgentSessionRequests(db, owner);
		expect(
			requests.find(({ id }) => id === malformed!.id)?.projectId,
		).toBeNull();
		expect(requests.find(({ id }) => id === row.id)?.projectId).toBe(
			"project-docs",
		);
		for (const request of [row, previouslyFiled!]) {
			expect(
				await getWorkItemBySourceIntentId(db, {
					orgId: owner.organizationId,
					sourceIntentId: `request-filing:${request.id}`,
				}),
			).toMatchObject({ disposition: "proposed", projectId: "project-docs" });
		}
	});
	it("recovers Work from filed rows with 201 projects without filing new rows", async () => {
		const { db, row, model } = await fixture();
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
			row,
			projectId: "project-docs",
			by: "auto",
			confidence: 0.9,
			reason: "Matches the installation brief",
			actionable: true,
			now,
		});
		const [unfiled] = await recordAgentSessionRequests(db, {
			...owner,
			harness: "codex",
			sessionKey: "session-example",
			sourceKey: "next-prompt",
			sourceAt: now,
			now,
			requests: [{ kind: "request", text: "Update the API guide" }],
		});

		await autoFileRequests(db, model, { ...owner, now });
		await autoFileRequests(db, model, { ...owner, now });

		expect(model).not.toHaveBeenCalled();
		expect(model.chooseProject).not.toHaveBeenCalled();
		expect(
			(await listAgentSessionRequests(db, owner)).find(
				(request) => request.id === unfiled!.id,
			),
		).toMatchObject({ projectId: null });
		expect(await listRequestFilings(db, owner)).toHaveLength(1);
		expect(await db.select().from(workItems)).toMatchObject([
			{ projectId: "project-docs", sourceIntentId: `request-filing:${row.id}` },
		]);
	});
	it("retains captured requests after a foreign project choice", async () => {
		const { db, row, model } = await fixture();
		model.chooseProject = async () => ({
			projectId: "foreign-project",
			confidence: 0.9,
			actionable: true,
		});
		await autoFileRequests(db, model, { ...owner, now });
		expect(await listRequestFilings(db, owner)).toMatchObject([
			{
				metadata: {
					pending: true,
					projectId: null,
					reason: "Left unfiled: Unknown filing project.",
				},
			},
		]);
		expect((await listAgentSessionRequests(db, owner))[0]).toMatchObject({
			id: row.id,
			projectId: null,
		});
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
			expect(await listRequestFilings(db, owner)).toHaveLength(1);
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
			await autoFileRequests(db, model, { ...owner, now });
			if (["foreign", "conflicting"].includes(scenario)) {
				expect(await listRequestFilings(db, owner)).toMatchObject([
					{ metadata: { pending: true, projectId: null, workItemId: null } },
				]);
				expect((await listAgentSessionRequests(db, owner))[0]).toMatchObject({
					id: row.id,
					projectId: null,
				});
			} else {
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
