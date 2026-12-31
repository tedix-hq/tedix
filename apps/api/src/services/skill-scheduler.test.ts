import { withCoreStore } from "@tedix/db/core-store/scope";
import { listSkillRunsForSkill } from "@tedix/db/queries/skill-runs/list";
import { getSkillSchedule } from "@tedix/db/queries/skill-schedules/reads";
import type { PersonalResourceDelegationRow } from "@tedix/db/schema/personal-resource-delegations";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedCoreTedi,
} from "../../test/core-postgres";
import { scheduledPersonalResourceEnvelope } from "./personal-resource-delegation-source";
import { dispatchDueSkillSchedules } from "./skill-scheduler";

async function schedulerFixture(owners: string[]) {
	const { db, engine, url } = await migratedCoreFixture();
	await seedCoreOrganizations(db, "org-1");
	for (const owner of owners) await seedCoreTedi(db, "org-1", owner);
	const manifest =
		'---\ncapabilities:\n  schedule:\n    cron: "0 * * * *"\n    enabled: true\n---';
	const files = JSON.stringify({ "scripts/workflow.ts": "export default {};" });
	async function seedSchedule(
		id: string,
		skillOwner: string,
		scheduleOwner: string,
		nextFireAt: string,
		localSlots?: string,
	) {
		await engine.query(
			`
			INSERT INTO skill_entries (id, organization_id, tedi_id, title, content, files, lifecycle_state)
			VALUES ($1, 'org-1', $2, 'Scheduled skill', $3, $4, 'active')
		`,
			[
				id,
				skillOwner,
				localSlots
					? manifest.replace(
							"capabilities:",
							`runsAt: ${localSlots}\ncapabilities:`,
						)
					: manifest,
				files,
			],
		);
		await engine.query(
			`
			INSERT INTO skill_schedules (id, organization_id, skill_id, tedi_id, cron, params, next_fire_at)
			VALUES ($1, 'org-1', $1, $2, '0 * * * *', '{}', $3)
		`,
			[id, scheduleOwner, nextFireAt],
		);
	}
	const bindings = { CORE_STORE: "postgres", CORE_DATABASE_URL: url };
	return { db, engine, bindings, seedSchedule };
}

it("skips a paused tedi's slot and dispatches its next slot after resume", async () => {
	const { db, engine, bindings, seedSchedule } = await schedulerFixture([
		"owner",
	]);
	await seedSchedule("skill", "owner", "owner", "2026-12-16T04:00:00.000Z");
	const fetch = vi.fn(async () =>
		Response.json({ runId: "run", workflowInstanceId: "workflow" }),
	);
	const env = {
		...bindings,
		ENVIRONMENT: "production",
		SKILL_RUNTIME: { fetch },
	} as unknown as CloudflareEnv;
	const dispatch = (hour: number) =>
		withCoreStore(env, () =>
			dispatchDueSkillSchedules(env, Date.UTC(2026, 11, 16, hour)),
		);
	await engine.exec("UPDATE tedis SET status='paused' WHERE id='owner'");
	const first = await dispatch(4);
	expect(first).toMatchObject({
		suppressed: 1,
		dispatched: 0,
		runs: [{ status: "skipped", runId: expect.any(String) }],
	});
	expect(await dispatch(4)).toMatchObject({ due: 0 });
	expect(await dispatch(5)).toMatchObject({ suppressed: 1, dispatched: 0 });
	expect(fetch).not.toHaveBeenCalled();
	await engine.exec("UPDATE tedis SET status='active' WHERE id='owner'");
	expect(await dispatch(5)).toMatchObject({ due: 0 });
	expect(
		await listSkillRunsForSkill(db, "org-1", "skill", "production", {
			status: "skipped",
		}),
	).toMatchObject([
		{
			status: "skipped",
			startedAt: "2026-12-16T05:00:00.000Z",
			errorPreview: "The tedi was paused when this run was due.",
			trigger: "scheduled",
		},
		{
			id: first.runs[0]?.runId,
			status: "skipped",
			startedAt: "2026-12-16T04:00:00.000Z",
		},
	]);
	expect(await dispatch(6)).toMatchObject({ dispatched: 1 });
});

it("pauses a scheduled skill before dispatch when its tedi's member is gone", async () => {
	const { db, engine, bindings, seedSchedule } = await schedulerFixture([
		"tedi",
	]);
	await seedSchedule("skill", "tedi", "tedi", "2026-12-16T04:00:00.000Z");
	await engine.exec(
		"UPDATE tedis SET owner_user_id='former-member' WHERE id='tedi'",
	);
	const fetch = vi.fn();
	const env = {
		...bindings,
		SKILL_RUNTIME: { fetch },
	} as unknown as CloudflareEnv;
	await withCoreStore(env, () =>
		dispatchDueSkillSchedules(env, Date.UTC(2026, 11, 16, 4)),
	);
	expect(fetch).not.toHaveBeenCalled();
	expect(await getSkillSchedule(db, "skill", "org-1")).toMatchObject({
		enabled: false,
		lastError: expect.stringContaining("no longer a member"),
	});
});

it("dispatches a healthy schedule after advancing a full batch of stale owners", async () => {
	const { db, bindings, seedSchedule } = await schedulerFixture([
		"current-owner",
		"former-owner",
	]);
	for (let index = 0; index < 50; index++) {
		const id = `stale-${index}`;
		await seedSchedule(
			id,
			"current-owner",
			"former-owner",
			"2026-12-15T00:00:00.000Z",
		);
	}
	await seedSchedule(
		"healthy",
		"current-owner",
		"current-owner",
		"2026-12-16T04:00:00.000Z",
	);

	const fetch = vi.fn(async () =>
		Response.json({
			runId: "healthy-run",
			workflowInstanceId: "healthy-workflow",
		}),
	);
	const env = {
		...bindings,
		SKILL_RUNTIME: { fetch },
	} as unknown as CloudflareEnv;
	const dispatch = (now: number) =>
		withCoreStore(env, () => dispatchDueSkillSchedules(env, now));
	const first = await dispatch(Date.UTC(2026, 11, 16, 4));
	expect(first).toMatchObject({ due: 50, dispatched: 0, failed: 50 });
	expect(await getSkillSchedule(db, "stale-0", "org-1")).toMatchObject({
		nextFireAt: "2026-12-16T05:00:00.000Z",
		lastError: expect.stringMatching(/\S/),
		lastRunId: null,
		lastFireAt: null,
	});
	expect(fetch).not.toHaveBeenCalled();

	const second = await dispatch(Date.UTC(2026, 11, 16, 4, 1));
	expect(second).toMatchObject({
		due: 1,
		dispatched: 1,
		failed: 0,
		runs: [{ skillId: "healthy", runId: "healthy-run", status: "dispatched" }],
	});
	expect(fetch).toHaveBeenCalledTimes(1);
});

it("dispatches at 09:00 Berlin time on both sides of the spring clock change", async () => {
	const { db, bindings, seedSchedule } = await schedulerFixture(["owner"]);
	const friday = "2026-03-27T08:00:00.000Z";
	const monday = "2026-03-30T07:00:00.000Z";
	await seedSchedule(
		"skill",
		"owner",
		"owner",
		friday,
		'{timeZone: Europe/Berlin, times: ["09:00"], days: [1,2,3,4,5]}',
	);
	const fetch = vi.fn(async () =>
		Response.json({
			runId: "scheduled-run",
			workflowInstanceId: "scheduled-workflow",
		}),
	);
	const env = {
		...bindings,
		SKILL_RUNTIME: { fetch },
	} as unknown as CloudflareEnv;
	const dispatch = (at: string) =>
		withCoreStore(env, () => dispatchDueSkillSchedules(env, Date.parse(at)));

	expect(await dispatch(friday)).toMatchObject({ dispatched: 1 });
	expect(await getSkillSchedule(db, "skill", "org-1")).toMatchObject({
		nextFireAt: monday,
	});
	expect(await dispatch("2026-03-29T07:00:00Z")).toMatchObject({
		dispatched: 0,
	});
	expect(await dispatch(monday)).toMatchObject({ dispatched: 1 });
	expect(await getSkillSchedule(db, "skill", "org-1")).toMatchObject({
		nextFireAt: "2026-03-31T07:00:00.000Z",
	});
});

it("dispatches a due schedule when the budget-status fetch times out", async () => {
	const { bindings, seedSchedule } = await schedulerFixture(["owner"]);
	await seedSchedule("skill", "owner", "owner", "2026-12-16T04:00:00.000Z");

	const budgetStarted = Promise.withResolvers<void>();
	const budgetFetch = vi.fn(
		(_url: string, init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) => {
				const signal = init?.signal;
				signal?.addEventListener("abort", () => reject(signal.reason), {
					once: true,
				});
				budgetStarted.resolve();
			}),
	);
	const dispatch = vi.fn(async () =>
		Response.json({
			runId: "scheduled-run",
			workflowInstanceId: "scheduled-workflow",
		}),
	);
	const env = {
		...bindings,
		TEDI_SERVICE: { fetch: budgetFetch },
		SKILL_RUNTIME: { fetch: dispatch },
	} as unknown as CloudflareEnv;

	const controller = new AbortController();
	using timeout = vi
		.spyOn(AbortSignal, "timeout")
		.mockReturnValue(controller.signal);
	try {
		const scan = withCoreStore(env, () =>
			dispatchDueSkillSchedules(env, Date.UTC(2026, 11, 16, 4)),
		);
		await Promise.race([budgetStarted.promise, scan]);
		expect(budgetFetch).toHaveBeenCalledWith(
			expect.stringContaining("/__admin/budget-status"),
			expect.objectContaining({ signal: controller.signal }),
		);
		expect(dispatch).not.toHaveBeenCalled();
		controller.abort(new DOMException("Timed out", "TimeoutError"));
		expect(await scan).toMatchObject({
			dispatched: 1,
			failed: 0,
			runs: [
				{ skillId: "skill", runId: "scheduled-run", status: "dispatched" },
			],
		});
		expect(dispatch).toHaveBeenCalledTimes(1);
	} finally {
		controller.abort();
	}
});

it.each([
	{
		label: "missing run ID",
		response: Response.json({ workflowInstanceId: "scheduled-workflow" }),
	},
	{
		label: "empty run ID",
		response: Response.json({
			runId: "",
			workflowInstanceId: "scheduled-workflow",
		}),
	},
	{
		label: "missing workflow instance ID",
		response: Response.json({ runId: "scheduled-run" }),
	},
	{
		label: "an oversized error body",
		response: new Response("x".repeat(8192), { status: 503 }),
	},
])(
	"records no dispatch for an admission response with $label",
	async ({ response }) => {
		const { db, bindings, seedSchedule } = await schedulerFixture(["owner"]);
		const scheduledFireAt = "2026-12-16T04:00:00.000Z";
		await seedSchedule("skill", "owner", "owner", scheduledFireAt);
		const env = {
			...bindings,
			SKILL_RUNTIME: { fetch: async () => response },
		} as unknown as CloudflareEnv;

		const scan = await withCoreStore(env, () =>
			dispatchDueSkillSchedules(env, Date.parse(scheduledFireAt)),
		);
		expect(scan).toMatchObject({
			dispatched: 0,
			failed: 1,
			runs: [{ status: "failed", error: expect.stringMatching(/\S/) }],
		});
		const error = scan.runs[0]!.error;
		if (!response.ok) {
			expect(error).toContain(String(response.status));
			expect(error).not.toContain("xxxxxxxx");
		}
		expect(await getSkillSchedule(db, "skill", "org-1")).toMatchObject({
			lastRunId: null,
			lastFireAt: null,
			nextFireAt: scheduledFireAt,
			lastError: error,
		});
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

	it("pins access to the newest grant for a resource across skill revisions", () => {
		const older = {
			...row,
			id: "40000000-0000-4000-8000-000000000004",
			skillRevision: 1,
			toolIds: ["read_thread"],
		};
		expect(scheduledPersonalResourceEnvelope([row, older])?.sources).toEqual([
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
		]);
	});
});
