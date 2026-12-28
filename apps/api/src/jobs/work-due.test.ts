import { workDue } from "@tedix/db/schema-pg/tables/work";
import { expect, it, vi } from "vite-plus/test";
import { createCoreStore } from "@tedix/db/core-store/client";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { WORK_DUE_KINDS } from "@tedix/db/schema/work-due";
import { migratedCoreFixture } from "../../test/core-postgres";
import { dispatchWorkDue } from "./work-due";

const maintenance = vi.hoisted(() => vi.fn().mockResolvedValue({}));
vi.mock("@tedix/db/core-store/client", async (original) => ({
	...(await original<typeof import("@tedix/db/core-store/client")>()),
	createCoreStore: vi.fn(),
}));
vi.mock("./work-maintenance-due", () => ({
	dispatchMaintenanceDue: maintenance,
}));

const handlers = vi.hoisted(() => ({
	approval: vi.fn().mockResolvedValue({}),
	redrive: vi.fn().mockResolvedValue({}),
	review: vi.fn().mockResolvedValue({}),
	delegation: vi.fn().mockResolvedValue({}),
	supervision: vi.fn().mockResolvedValue({}),
	orphan: vi.fn().mockResolvedValue({}),
	attempt: vi.fn().mockResolvedValue({}),
}));
vi.mock("./approval-expiry", () => ({
	expireOverdueApprovals: handlers.approval,
}));
vi.mock("./work-approval-redrive", () => ({
	dispatchWorkApprovalRedrives: handlers.redrive,
}));
vi.mock("./interaction-follow-through", () => ({
	dispatchInteractionReviews: handlers.review,
}));
vi.mock("./delegated-run-deadline-sweep", () => ({
	sweepDelegatedRunDeadlines: handlers.delegation,
}));
vi.mock("./agent-run-supervision", () => ({
	dispatchAgentRunSupervision: handlers.supervision,
}));
vi.mock("./platform-tick", () => ({ sweepOrphanRunsTick: handlers.orphan }));
vi.mock("./work-attempt-lease-sweeper", () => ({
	runWorkAttemptLeaseSweeperTick: handlers.attempt,
}));
const closeRequests = vi.hoisted(() => vi.fn().mockResolvedValue({}));
vi.mock("@tedix/db/queries/work-items/closed-work-requests", () => ({
	closeRequestsOfClosedWork: closeRequests,
}));

it("dispatches each kind at its due time from a single claim, with no early object reads", async () => {
	const queries: string[] = [];
	const { db } = await migratedCoreFixture((query) => queries.push(query));
	vi.mocked(createCoreStore).mockResolvedValue({ db, close: async () => {} });
	const now = Date.now();
	await db.insert(workDue).values(
		WORK_DUE_KINDS.map((kind) => ({
			orgId: "org",
			kind,
			objectId: kind,
			dueAt: new Date(now).toISOString(),
		})),
	);
	queries.length = 0;
	const env = { CORE_STORE: "postgres", TEDI_SERVICE: {} } as CloudflareEnv;
	const track = async (_kind: string, run: () => Promise<unknown>) => {
		await run();
	};
	const dispatch = (at: number) =>
		withCoreStore(env, () => dispatchWorkDue(env, at, track));
	await dispatch(now - 1);
	expect(queries).toHaveLength(1);
	for (const handler of Object.values(handlers))
		expect(handler).not.toHaveBeenCalled();
	queries.length = 0;
	await dispatch(now);
	const entries = Object.values(handlers);
	for (const [index, handler] of entries.entries()) {
		expect(handler).toHaveBeenCalledTimes(1);
		const kind = WORK_DUE_KINDS[index]!;
		expect(handler).toHaveBeenCalledWith(
			...(kind === "approval-expiry" || kind === "orphan-run-sweep"
				? [env, [kind]]
				: kind === "agent-run-supervision" ||
					  kind === "interaction-review-dispatch"
					? [env, now, [kind], expect.any(Function)]
					: [env, now, [kind]]),
		);
	}
	expect(closeRequests).toHaveBeenCalledWith(
		expect.anything(),
		[expect.objectContaining({ objectId: "closed-work-requests" })],
		new Date(now).toISOString(),
	);
	expect(maintenance).toHaveBeenCalledTimes(5);
	for (const kind of [
		"lane-stale",
		"outbound-review",
		"stale-delegation",
		"uncontracted-child",
		"repository-observer",
	]) {
		expect(maintenance).toHaveBeenCalledWith(env, kind, now, [
			expect.objectContaining({ orgId: "org", objectId: kind }),
		]);
	}
	// One claim, then only bounded claim-release statements; no source scans.
	expect(
		queries.filter((query) => query.includes("SELECT org_id")),
	).toHaveLength(1);
	for (const query of queries) expect(query).toMatch(/work_due/);
	await dispatch(now + 1);
	for (const handler of entries) expect(handler).toHaveBeenCalledTimes(1);
	handlers.redrive.mockResolvedValueOnce({ observed: 0 });
	handlers.review.mockImplementationOnce(async (_env, _time, ids, retire) => {
		retire(ids);
		return { interactionReviews: 0 };
	});
	await dispatch(now + 120_000);
	// Timers whose handler can never act on the object as it stands end here
	// instead of coming due again every tick.
	expect(
		(await db.select().from(workDue)).map((row) => row.kind).sort(),
	).toEqual(
		WORK_DUE_KINDS.filter(
			(kind) =>
				![
					"work-approval-redrive",
					"interaction-review-dispatch",
					"unread-lead-question",
					"closed-work-requests",
					"lane-stale",
					"stale-delegation",
				].includes(kind),
		).sort(),
	);
});
