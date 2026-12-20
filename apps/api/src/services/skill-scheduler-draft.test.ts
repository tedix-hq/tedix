import "@tedix/db/test/register-mocked-d1-client";
import { expect, it, vi } from "vite-plus/test";
const mocks = vi.hoisted(() => ({
	listDueSkillSchedules: vi.fn(),
	getSkillEntry: vi.fn(),
	pauseSkillSchedule: vi.fn(),
	listSchedulesWithFailedLastRun: vi.fn(async () => [] as unknown[]),
	recordSkillScheduleRetry: vi.fn(),
	recordSkillScheduleError: vi.fn(async () => undefined),
	advanceSkillScheduleToSlot: vi.fn(),
	migrateFactorySlotGuard: vi.fn(async () => true),
	recordSkillScheduleDispatch: vi.fn(),
}));
const raiseSkillStoppedNotice = vi.hoisted(() =>
	vi.fn(async () => ({ raised: true })),
);
vi.mock("@tedix/db/queries/skill-stop-notice", () => ({
	raiseSkillStoppedNotice,
}));
vi.mock("@tedix/db/queries/personal-resource-delegations", () => ({
	listActiveSkillPersonalResourceDelegations: vi.fn(async () => []),
}));
vi.mock("@tedix/db/client", () => ({ createDbClient: () => ({}) }));
vi.mock("@tedix/db/queries/cognitive/skill-lookups", () => ({
	getSkillEntry: mocks.getSkillEntry,
}));
vi.mock("@tedix/db/queries/skill-schedules/dispatch", async (load) => ({
	...(await load<
		typeof import("@tedix/db/queries/skill-schedules/dispatch")
	>()),
	advanceSkillScheduleToSlot: mocks.advanceSkillScheduleToSlot,
	listDueSkillSchedules: mocks.listDueSkillSchedules,
	listSchedulesWithFailedLastRun: mocks.listSchedulesWithFailedLastRun,
	migrateFactorySlotGuard: mocks.migrateFactorySlotGuard,
	recordSkillScheduleDispatch: mocks.recordSkillScheduleDispatch,
	recordSkillScheduleError: mocks.recordSkillScheduleError,
	recordSkillScheduleRetry: mocks.recordSkillScheduleRetry,
}));
vi.mock("@tedix/db/queries/skill-schedules/lifecycle", async (load) => ({
	...(await load<
		typeof import("@tedix/db/queries/skill-schedules/lifecycle")
	>()),
	pauseSkillSchedule: mocks.pauseSkillSchedule,
}));
vi.mock("../kernel/runtime-submission-bridge", () => ({
	recordTediSubmissionStarted: vi.fn(),
}));
vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediById: vi.fn(),
}));
import { dispatchDueSkillSchedules } from "./skill-scheduler";
it.each([
	{ lifecycleState: "draft", tags: null },
	{ lifecycleState: "archived", tags: null },
])(
	"pauses a stored $lifecycleState timer without dispatching a run",
	async ({ lifecycleState, tags }) => {
		mocks.listDueSkillSchedules.mockResolvedValue([
			{ id: "timer", skillId: "skill", tediId: "tedi", organizationId: "org" },
		]);
		mocks.getSkillEntry.mockResolvedValue({
			id: "skill",
			tediId: "tedi",
			lifecycleState,
			tags,
		});
		const fetch = vi.fn();
		const result = await dispatchDueSkillSchedules(
			{ DB: {}, SKILL_RUNTIME: { fetch } } as unknown as CloudflareEnv,
			Date.now(),
		);
		expect(result).toMatchObject({ dispatched: 0, failed: 0, suppressed: 1 });
		expect(mocks.pauseSkillSchedule).toHaveBeenCalledWith(
			expect.anything(),
			"skill",
			"org",
		);
		expect(fetch).not.toHaveBeenCalled();
	},
);
