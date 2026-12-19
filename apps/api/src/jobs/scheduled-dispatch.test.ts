vi.mock("@tedix/db/queries/audit-delivery", () => ({
	drainAuditDeliveryOutbox: vi.fn().mockResolvedValue(0),
}));
import { describe, expect, it, vi } from "vite-plus/test";
import { scheduled } from "./scheduled-dispatch";
import {
	MAINTENANCE_CRONS,
	MAINTENANCE_TRIGGER,
} from "./staggered-maintenance";
import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";

const catchup = vi.hoisted(() => ({
	sessionEvents: vi.fn().mockResolvedValue({ queued: 0 }),
	providerEvents: vi.fn().mockResolvedValue({ dispatched: 0 }),
	providerConnectionChecks: vi.fn().mockResolvedValue({ working: 1 }),
	commitment: vi.fn().mockResolvedValue({ observed: 0, dispatched: 0 }),
	billing: vi.fn(),
	retune: vi.fn().mockResolvedValue({ orgs: 0 }),
	stall: vi.fn().mockResolvedValue(0),
	thinning: vi.fn().mockResolvedValue({ status: "off" }),
	cacheExpiry: vi.fn().mockResolvedValue(3),
	paths: [] as string[],
	outcomes: [] as Array<{ id: string; status: "success" | "failure" }>,
}));
vi.mock("./decision-outcome-labeller", () => ({
	runDecisionOutcomeLabeller: vi
		.fn()
		.mockResolvedValue({ immediate: 0, delayed: 0 }),
}));
vi.mock("./agent-session-event-drain", () => ({
	dispatchPendingAgentSessionEvents: catchup.sessionEvents,
}));
vi.mock("./provider-events", () => ({
	maintainProviderEvents: catchup.providerEvents,
}));
vi.mock("./provider-connection-checks", () => ({
	runProviderConnectionChecks: catchup.providerConnectionChecks,
}));
vi.mock("./tedi-memory-reflection", () => ({
	dispatchTediMemoryReflection: vi.fn().mockResolvedValue({}),
}));
vi.mock("./workstation-lease-reaper", () => ({
	runWorkstationLeaseReaperTick: vi.fn().mockResolvedValue({}),
}));
vi.mock("./workstation-compute-metering", () => ({
	runWorkstationComputeMeteringTick: vi.fn().mockResolvedValue({}),
}));
vi.mock("./routing-retune", () => ({ retuneOrgRouting: catchup.retune }));
vi.mock("./billing-cron", () => ({
	runBillingAndGatewayCostTick: catchup.billing,
}));
vi.mock("./platform-tick", () => ({
	dispatchGraphProjectionDrains: vi.fn(),
	dispatchDueSkillSchedulesTick: vi.fn(),
	dispatchDueAppTriggersTick: vi.fn(),
	sweepOrphanRunsTick: vi.fn(),
	runAlwaysOnKeepalive: vi.fn(),
}));
vi.mock("./delegated-run-deadline-sweep", () => ({
	sweepDelegatedRunDeadlines: vi.fn().mockResolvedValue({}),
}));
vi.mock("./dispatcher-health-alarm", () => ({
	runDispatcherHealthAlarm: vi.fn().mockResolvedValue({}),
}));
vi.mock("./approval-expiry", () => ({
	expireOverdueApprovals: vi.fn().mockResolvedValue({ expired: 0 }),
}));
vi.mock("./work-attempt-lease-sweeper", () => ({
	runWorkAttemptLeaseSweeperTick: vi.fn(),
	runWorkMaintenanceTick: vi.fn().mockResolvedValue({}),
}));
vi.mock("./work-due", () => ({
	dispatchWorkDue: vi.fn().mockImplementation(async (_env, _time, track) => {
		for (const kind of [
			"approval-expiry",
			"work-approval-redrive",
			"interaction-review-dispatch",
			"delegated-run-deadline-sweep",
			"agent-run-supervision",
			"orphan-run-sweep",
			"work-attempt-lease-sweep",
			"lane-stale",
			"outbound-review",
			"stale-delegation",
			"uncontracted-child",
			"repository-observer",
		])
			await track(kind, async () => ({ due: 0 }));
		return { due: 0 };
	}),
}));
vi.mock("../rpc/routers/kernel/owner-tool-settle", () => ({
	runQueuedOwnerToolApprovals: vi.fn().mockResolvedValue(0),
}));
vi.mock("../rpc/context", () => ({ createContext: vi.fn() }));
vi.mock("./orphan-workflow-cleanup", () => ({
	cleanupOrphanWorkflows: vi.fn().mockResolvedValue({}),
}));
vi.mock("./d1-retention", () => ({
	runD1RetentionTick: vi.fn().mockResolvedValue({}),
}));
vi.mock(
	"@tedix/db/queries/deletion-inventory/identity-routing-cache-keys",
	() => ({
		pruneExpiredIdentityRoutingCacheKeys: catchup.cacheExpiry,
	}),
);
vi.mock("../services/os-output-asset-gc", () => ({
	sweepDeletedOrganizationOutputAssets: vi.fn().mockResolvedValue(0),
}));
vi.mock("./kernel-request-reconcile", () => ({
	reconcileDueKernelRequests: vi.fn(),
}));
vi.mock("./interaction-follow-through", () => ({
	dispatchInteractionReviews: vi.fn(),
}));
vi.mock("./work-approval-redrive", () => ({
	dispatchWorkApprovalRedrives: vi.fn(),
}));
vi.mock("./commitment-wakes", () => ({
	dispatchCommitmentWakes: catchup.commitment,
}));
vi.mock("./stall-recovery", () => ({ dispatchStallRecovery: catchup.stall }));
vi.mock("./work-routing", () => ({
	dispatchWorkRouting: vi.fn().mockResolvedValue({ delegated: 0, reserved: 0 }),
}));
vi.mock("./repository-observer", () => ({
	maintainRepositoryObservers: vi.fn().mockResolvedValue({ overdue: 0 }),
}));
vi.mock("./support-maintenance", () => ({
	maintainSupport: vi.fn().mockResolvedValue({ mirrors: 0 }),
}));
vi.mock("../services/os-output-revision-thinning", () => ({
	runOutputRevisionThinningTick: catchup.thinning,
}));
vi.mock("./platform-cron-receipts", () => ({
	withPlatformCronReceipts: async (
		_env: unknown,
		run: () => Promise<unknown>,
	) => run(),
	runPlatformCronPath: async (
		_env: unknown,
		event: ScheduledController,
		id: string,
		run: () => Promise<unknown>,
	) => {
		catchup.paths.push(id);
		try {
			await run();
			catchup.outcomes.push({ id, status: "success" });
		} catch (error) {
			catchup.outcomes.push({ id, status: "failure" });
			throw error;
		}
	},
}));

const ALLOWED_ENV_READS = new Set([
	"TEDIX_FLEET_AUTHORITY_MODE",
	// Symbol coercion guards used by runtimes and matchers; never bindings.
	"then",
	Symbol.toPrimitive,
	Symbol.toStringTag,
]);

function poisonedDisabledEnv(accessed: Array<string | symbol>): CloudflareEnv {
	return new Proxy(
		{},
		{
			get(_target, property) {
				if (property === "TEDIX_FLEET_AUTHORITY_MODE") return "disabled";
				if (ALLOWED_ENV_READS.has(property as string)) return undefined;
				accessed.push(property);
				throw new Error(`disabled-mode cron accessed env.${String(property)}`);
			},
		},
	) as CloudflareEnv;
}

describe("scheduled dispatch under disabled fleet authority", () => {
	it("keeps every staggered fleet job behind the authority gate", async () => {
		const accessed: Array<string | symbol> = [];
		for (const [id, cron] of Object.entries(MAINTENANCE_CRONS)) {
			// Jobs that run in every mode; models.dev pricing also feeds the
			// Providers page and BYOK cost on self-hosted installations.
			if (
				id === "content-sync" ||
				id === "routing-retune" ||
				id === "factory-weight-update" ||
				id === "identity-routing-cache-expiry" ||
				id === "provider-connection-checks" ||
				id === "models-dev-sync"
			)
				continue;
			await scheduled(
				{
					cron: MAINTENANCE_TRIGGER,
					scheduledTime: Date.parse(
						nextSkillScheduleFireAt(cron, Date.UTC(2026, 0, 1) - 1),
					),
					noRetry: () => {},
				},
				poisonedDisabledEnv(accessed),
				{} as ExecutionContext,
			);
		}
		expect(accessed).toEqual([]);
	});

	it("runs provider connection checks even with fleet authority disabled", async () => {
		const scheduledTime = Date.UTC(2026, 11, 12, 0, 33);
		const env = { TEDIX_FLEET_AUTHORITY_MODE: "disabled" } as CloudflareEnv;
		await scheduled(
			{ cron: MAINTENANCE_TRIGGER, scheduledTime, noRetry: () => {} },
			env,
			{} as ExecutionContext,
		);
		expect(catchup.providerConnectionChecks).toHaveBeenCalledWith(
			env,
			scheduledTime,
		);
	});

	it("runs identity cache expiry on an installation maintenance slot", async () => {
		const scheduledTime = Date.UTC(2026, 11, 11, 20, 9);
		await scheduled(
			{ cron: MAINTENANCE_TRIGGER, scheduledTime, noRetry: () => {} },
			{
				TEDIX_FLEET_AUTHORITY_MODE: "disabled",
				IDENTITY_ROUTING_KV: {},
				DB: {},
			} as CloudflareEnv,
			{} as ExecutionContext,
		);
		expect(catchup.cacheExpiry).toHaveBeenCalledWith(
			expect.anything(),
			scheduledTime,
		);
		expect(catchup.outcomes).toContainEqual({
			id: "identity-routing-cache-expiry",
			status: "success",
		});
	});
});

it("logs a content-free exception when a cron path throws and continues siblings", async () => {
	const secret = "Bearer secret-from-provider";
	catchup.paths.length = 0;
	catchup.outcomes.length = 0;
	catchup.billing.mockReset().mockRejectedValueOnce(
		new Error(secret, {
			cause: new TypeError(`invalid ${secret}`),
		}),
	);
	const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		await scheduled(
			{
				cron: "*/15 * * * *",
				scheduledTime: Date.UTC(2026, 8, 24, 0, 6),
				noRetry: () => {},
			},
			{
				TEDIX_FLEET_AUTHORITY_MODE: "co-located",
				DB: {},
				TEDI_SERVICE: {},
			} as unknown as CloudflareEnv,
			{
				waitUntil: () => {},
				passThroughOnException: () => {},
				props: {},
			} as unknown as ExecutionContext,
		);
		expect(catchup.outcomes).toContainEqual({
			id: "billing-and-gateway-cost",
			status: "failure",
		});
		expect(catchup.outcomes).toContainEqual({
			id: "workstation-lease-reaper",
			status: "success",
		});
		const record = errorLog.mock.calls
			.map(([line]) => JSON.parse(String(line)))
			.find((entry) => entry.event === "platform.cron.path_failed");
		expect(record).toEqual({
			event: "platform.cron.path_failed",
			scheduleId: "billing-and-gateway-cost",
			exception: { type: "Error", cause: { type: "TypeError" } },
			causeChain: [{}],
		});
		expect(JSON.stringify(errorLog.mock.calls)).not.toContain(secret);
	} finally {
		errorLog.mockRestore();
	}
});

it("records a failed module load and still runs later paths", async () => {
	catchup.outcomes.length = 0;
	vi.doMock("./support-maintenance", () => {
		throw new Error("support maintenance module failed to load");
	});
	try {
		await scheduled(
			{
				cron: "*/15 * * * *",
				scheduledTime: Date.UTC(2026, 11, 18, 0, 15),
				noRetry: () => {},
			},
			{
				TEDIX_FLEET_AUTHORITY_MODE: "co-located",
				DB: {},
				TEDI_SERVICE: {},
			} as CloudflareEnv,
			{} as ExecutionContext,
		);
		expect(catchup.outcomes).toContainEqual({
			id: "support-maintenance",
			status: "failure",
		});
		expect(catchup.outcomes).toContainEqual({
			id: "billing-and-gateway-cost",
			status: "success",
		});
	} finally {
		vi.doUnmock("./support-maintenance");
	}
});

it("records a failed health receipt when workflow creation rejects", async () => {
	catchup.outcomes.length = 0;
	const create = vi
		.fn()
		.mockRejectedValueOnce(new Error("workflow unavailable"));
	await scheduled(
		{
			cron: MAINTENANCE_TRIGGER,
			scheduledTime: Date.UTC(2026, 11, 18, 0, 25),
			noRetry: () => {},
		},
		{
			TEDIX_FLEET_AUTHORITY_MODE: "co-located",
			DB: {},
			TEDI_MCP_ACCESS_HEALTH_WORKFLOW: { create },
		} as CloudflareEnv,
		{ waitUntil: () => {} } as ExecutionContext,
	);
	expect(create).toHaveBeenCalledOnce();
	expect(catchup.outcomes).toEqual([
		{ id: "tedi-mcp-access-health", status: "failure" },
	]);
});
