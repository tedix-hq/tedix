import { createDbClient } from "@tedix/db/client";
import { getSkillSchedule } from "@tedix/db/queries/skill-schedules/reads";
import type { PersonalResourceDelegationRow } from "@tedix/db/schema/personal-resource-delegations";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
import { scheduledPersonalResourceEnvelope } from "./personal-resource-delegation-source";
import { dispatchDueSkillSchedules } from "./skill-scheduler";

it("dispatches a healthy schedule after advancing a full batch of stale owners", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const insertSkill = sqlite.prepare(`
		INSERT INTO skill_entries (id, organization_id, tedi_id, title, content, files, lifecycle_state)
		VALUES (?, 'org-1', 'current-owner', 'Scheduled skill', ?, ?, 'active')
	`);
	const insertSchedule = sqlite.prepare(`
		INSERT INTO skill_schedules (id, organization_id, skill_id, tedi_id, cron, params, next_fire_at)
		VALUES (?, 'org-1', ?, ?, '0 * * * *', '{}', ?)
	`);
	const manifest =
		'---\ncapabilities:\n  schedule:\n    cron: "0 * * * *"\n    enabled: true\n---';
	const files = JSON.stringify({ "scripts/workflow.ts": "export default {};" });
	for (let index = 0; index < 50; index++) {
		const id = `stale-${index}`;
		insertSkill.run(id, manifest, files);
		insertSchedule.run(id, id, "former-owner", "2026-12-15T00:00:00.000Z");
	}
	insertSkill.run("healthy", manifest, files);
	insertSchedule.run(
		"healthy",
		"healthy",
		"current-owner",
		"2026-12-16T04:00:00.000Z",
	);

	const binding = createD1Facade(sqlite);
	const db = createDbClient(binding);
	const fetch = vi.fn(async () =>
		Response.json({
			runId: "healthy-run",
			workflowInstanceId: "healthy-workflow",
		}),
	);
	const env = {
		DB: binding,
		SKILL_RUNTIME: { fetch },
	} as unknown as CloudflareEnv;
	const first = await dispatchDueSkillSchedules(env, Date.UTC(2026, 11, 16, 4));
	expect(first).toMatchObject({ due: 50, dispatched: 0, failed: 50 });
	expect(await getSkillSchedule(db, "stale-0", "org-1")).toMatchObject({
		nextFireAt: "2026-12-16T05:00:00.000Z",
		lastError: "scheduled skill or owning tedi no longer matches",
		lastRunId: null,
		lastFireAt: null,
	});
	expect(fetch).not.toHaveBeenCalled();

	const second = await dispatchDueSkillSchedules(
		env,
		Date.UTC(2026, 11, 16, 4, 1),
	);
	expect(second).toMatchObject({
		due: 1,
		dispatched: 1,
		failed: 0,
		runs: [{ skillId: "healthy", runId: "healthy-run", status: "dispatched" }],
	});
	expect(fetch).toHaveBeenCalledTimes(1);
});

it("dispatches a due schedule when the budget-status fetch times out", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(`
		INSERT INTO tedis (id, organization_id, name, slug)
		VALUES ('owner', 'org-1', 'Owner', 'owner');
		INSERT INTO skill_entries (id, organization_id, tedi_id, title, content, files, lifecycle_state)
		VALUES ('skill', 'org-1', 'owner', 'Scheduled skill',
			'---\ncapabilities:\n  schedule:\n    cron: "0 * * * *"\n    enabled: true\n---',
			'{"scripts/workflow.ts":"export default {};"}', 'active');
		INSERT INTO skill_schedules (id, organization_id, skill_id, tedi_id, cron, params, next_fire_at)
		VALUES ('schedule', 'org-1', 'skill', 'owner', '0 * * * *', '{}', '2026-12-16T04:00:00.000Z');
	`);

	const budgetFetch = vi.fn(
		(_url: string, init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) => {
				const signal = init?.signal;
				signal?.addEventListener("abort", () => reject(signal.reason), {
					once: true,
				});
			}),
	);
	const dispatch = vi.fn(async () =>
		Response.json({
			runId: "scheduled-run",
			workflowInstanceId: "scheduled-workflow",
		}),
	);
	const env = {
		DB: createD1Facade(sqlite),
		TEDI_SERVICE: { fetch: budgetFetch },
		SKILL_RUNTIME: { fetch: dispatch },
	} as unknown as CloudflareEnv;

	vi.useFakeTimers();
	const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
		const controller = new AbortController();
		setTimeout(
			() => controller.abort(new DOMException("Timed out", "TimeoutError")),
			ms,
		);
		return controller.signal;
	});
	try {
		const scan = dispatchDueSkillSchedules(env, Date.UTC(2026, 11, 16, 4));
		await vi.advanceTimersByTimeAsync(0);
		expect(budgetFetch).toHaveBeenCalledWith(
			expect.stringContaining("/__admin/budget-status"),
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		expect(timeout).toHaveBeenCalledWith(5000);
		await vi.advanceTimersByTimeAsync(4999);
		expect(dispatch).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(dispatch).toHaveBeenCalledTimes(1);
		expect(await scan).toMatchObject({
			dispatched: 1,
			failed: 0,
			runs: [
				{ skillId: "skill", runId: "scheduled-run", status: "dispatched" },
			],
		});
	} finally {
		timeout.mockRestore();
		vi.useRealTimers();
		sqlite.close();
	}
});

const invalidAdmissionResponse =
	"skill runtime returned an invalid admission response";

it.each([
	{
		label: "missing run ID",
		response: Response.json({ workflowInstanceId: "scheduled-workflow" }),
		error: invalidAdmissionResponse,
	},
	{
		label: "empty run ID",
		response: Response.json({
			runId: "",
			workflowInstanceId: "scheduled-workflow",
		}),
		error: invalidAdmissionResponse,
	},
	{
		label: "missing workflow instance ID",
		response: Response.json({ runId: "scheduled-run" }),
		error: invalidAdmissionResponse,
	},
	{
		label: "an oversized error body",
		response: new Response("x".repeat(8192), { status: 503 }),
		error:
			"skill runtime admission failed (503): response body exceeded the size limit",
	},
])(
	"records no dispatch for an admission response with $label",
	async ({ response, error }) => {
		const sqlite = createMigratedSqlite({ foreignKeys: false });
		try {
			const scheduledFireAt = "2026-12-16T04:00:00.000Z";
			sqlite.exec(`
			INSERT INTO skill_entries (id, organization_id, tedi_id, title, content, files, lifecycle_state)
			VALUES ('skill', 'org-1', 'owner', 'Scheduled skill',
				'---\ncapabilities:\n  schedule:\n    cron: "0 * * * *"\n    enabled: true\n---',
				'{"scripts/workflow.ts":"export default {};"}', 'active');
		`);
			sqlite
				.prepare(`
				INSERT INTO skill_schedules (id, organization_id, skill_id, tedi_id, cron, params, next_fire_at)
				VALUES ('schedule', 'org-1', 'skill', 'owner', '0 * * * *', '{}', ?)
			`)
				.run(scheduledFireAt);
			const binding = createD1Facade(sqlite);
			const env = {
				DB: binding,
				SKILL_RUNTIME: { fetch: async () => response },
			} as unknown as CloudflareEnv;

			expect(
				await dispatchDueSkillSchedules(env, Date.parse(scheduledFireAt)),
			).toMatchObject({
				dispatched: 0,
				failed: 1,
				runs: [{ status: "failed", error }],
			});
			expect(
				await getSkillSchedule(createDbClient(binding), "skill", "org-1"),
			).toMatchObject({
				lastRunId: null,
				lastFireAt: null,
				nextFireAt: scheduledFireAt,
				lastError: error,
			});
		} finally {
			sqlite.close();
		}
	},
);

describe("scheduled personal consent envelope", () => {
	const row = {
		id: "20000000-0000-4000-8000-000000000001",
		organizationId: "org-1",
		ownerUserId: "owner-1",
		tediId: "20000000-0000-4000-8000-000000000002",
		skillId: "20000000-0000-4000-8000-000000000003",
		skillRevision: 5,
		workspaceId: "20000000-0000-4000-8000-000000000004",
		resourceId: "20000000-0000-4000-8000-000000000005",
		connectionInstanceId: "20000000-0000-4000-8000-000000000006",
		providerId: "google-gmail",
		resourceType: "mailbox",
		providerResourceId: "owner@example.test",
		requiredScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
		operations: ["read"],
		toolIds: ["search_threads"],
		expiresAt: "2027-01-01T00:00:00.000Z",
		createdAt: "2026-10-15T00:00:00.000Z",
		revokedAt: null,
	} as unknown as PersonalResourceDelegationRow;

	it("admits no personal source without an active consent", () =>
		expect(scheduledPersonalResourceEnvelope([])).toBeUndefined());

	it("carries each consent forward as its exact pinned personal source", () =>
		expect(scheduledPersonalResourceEnvelope([row])).toEqual({
			version: 1,
			sources: [
				expect.objectContaining({
					connectionScope: "user",
					delegationId: row.id,
					workspaceResourceId: row.resourceId,
					personalOwnerUserId: row.ownerUserId,
					connectionInstanceId: row.connectionInstanceId,
					providerResourceId: row.providerResourceId,
					operations: ["read"],
					toolIds: ["search_threads"],
				}),
			],
		}));

	it("admits only the newest grant per resource across skill revisions", () => {
		const older = {
			...row,
			id: "40000000-0000-4000-8000-000000000004",
			skillRevision: 1,
		} as PersonalResourceDelegationRow;
		expect(
			scheduledPersonalResourceEnvelope([row, older])?.sources.map(
				(source) => source.delegationId,
			),
		).toEqual([row.id]);
	});
});
