import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { pruneExpiredIdentityRoutingCacheKeys } from "@tedix/db/queries/deletion-inventory/identity-routing-cache-keys";
import { recordPlatformCronExecutionFinish } from "@tedix/db/queries/platform-cron-executions/executions";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { migratedCoreDatabase } from "../../test/core-postgres";
import { runBillingAndGatewayCostTick } from "./billing-cron";
import { runProviderConnectionChecks } from "./provider-connection-checks";
import { scheduled } from "./scheduled-dispatch";
import {
	MAINTENANCE_CRONS,
	MAINTENANCE_TRIGGER,
} from "./staggered-maintenance";
import { runWorkstationComputeMeteringTick } from "./workstation-compute-metering";
import { runWorkstationLeaseReaperTick } from "./workstation-lease-reaper";

vi.mock("@tedix/db/queries/platform-cron-executions/executions", () => ({
	recordPlatformCronExecutionStart: vi.fn().mockResolvedValue(true),
	recordPlatformCronExecutionFinish: vi.fn(),
}));
vi.mock(
	"@tedix/db/queries/deletion-inventory/identity-routing-cache-keys",
	() => ({
		pruneExpiredIdentityRoutingCacheKeys: vi.fn().mockResolvedValue(3),
	}),
);
vi.mock("./provider-connection-checks", () => ({
	runProviderConnectionChecks: vi.fn(),
}));
vi.mock("./dispatcher-health-alarm", () => ({
	runDispatcherHealthAlarm: vi.fn(),
}));
vi.mock("./support-maintenance", () => {
	throw new Error("support maintenance module failed to load");
});
vi.mock("./agent-review-triage", () => ({ sweepAgentReviewTriage: vi.fn() }));
vi.mock("./billing-cron", () => ({ runBillingAndGatewayCostTick: vi.fn() }));
vi.mock("./workstation-compute-metering", () => ({
	runWorkstationComputeMeteringTick: vi.fn(),
}));
vi.mock("./workstation-lease-reaper", () => ({
	runWorkstationLeaseReaperTick: vi.fn(),
}));

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.restoreAllMocks());

function fire(cron: string, scheduledTime: number, env: CloudflareEnv) {
	return scheduled(
		{ cron, scheduledTime, noRetry: () => {} },
		env,
		{} as ExecutionContext,
	);
}

async function postgresEnv(bindings: Partial<CloudflareEnv>) {
	const { url } = await migratedCoreDatabase();
	return {
		...bindings,
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
	} as CloudflareEnv;
}

// These jobs are also allowed on installations with fleet authority disabled.
const INSTALLATION_MAINTENANCE = new Set([
	"content-sync",
	"decision-outcome-labeller",
	"factory-weight-update",
	"identity-routing-cache-expiry",
	"models-dev-sync",
	"provider-connection-checks",
	"routing-retune",
]);

it("does not touch fleet bindings on maintenance slots with authority disabled", async () => {
	const accessed: Array<string | symbol> = [];
	const env = new Proxy(
		{ TEDIX_FLEET_AUTHORITY_MODE: "disabled" } as CloudflareEnv,
		{
			get(target, property) {
				if (property === "TEDIX_FLEET_AUTHORITY_MODE") {
					return target.TEDIX_FLEET_AUTHORITY_MODE;
				}
				accessed.push(property);
				throw new Error(`disabled-mode cron accessed env.${String(property)}`);
			},
		},
	);
	for (const [id, cron] of Object.entries(MAINTENANCE_CRONS)) {
		if (INSTALLATION_MAINTENANCE.has(id)) continue;
		const due = nextSkillScheduleFireAt(cron, Date.UTC(2026, 0, 1) - 1);
		await fire(MAINTENANCE_TRIGGER, Date.parse(due), env);
	}
	expect(accessed).toEqual([]);
});

it("dispatches provider checks and identity cache expiry only at their slots with authority disabled", async () => {
	const env = await postgresEnv({
		TEDIX_FLEET_AUTHORITY_MODE: "disabled",
		IDENTITY_ROUTING_KV: {} as KVNamespace,
	});
	const cacheSlot = Date.UTC(2026, 11, 12, 0, 9);
	const providerSlot = Date.UTC(2026, 11, 12, 0, 33);
	await withCoreStore(env, async () => {
		await fire(MAINTENANCE_TRIGGER, cacheSlot, env);
		await fire(MAINTENANCE_TRIGGER, providerSlot, env);
	});

	expect(vi.mocked(pruneExpiredIdentityRoutingCacheKeys).mock.calls).toEqual([
		[expect.anything(), cacheSlot],
	]);
	expect(vi.mocked(runProviderConnectionChecks).mock.calls).toEqual([
		[env, providerSlot],
	]);
});

it("records import and job failures without leaking error content or skipping lease reaping", async () => {
	const secret = "Bearer secret-from-provider";
	vi.mocked(runBillingAndGatewayCostTick).mockRejectedValueOnce(
		new Error(secret, { cause: new TypeError(`invalid ${secret}`) }),
	);
	const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
	const env = await postgresEnv({
		TEDIX_FLEET_AUTHORITY_MODE: "co-located",
		TEDI_SERVICE: {} as CloudflareEnv["TEDI_SERVICE"],
	});
	await withCoreStore(env, () =>
		fire("*/15 * * * *", Date.UTC(2026, 11, 18, 0, 15), env),
	);

	const failures = vi
		.mocked(recordPlatformCronExecutionFinish)
		.mock.calls.map(([, receipt]) => receipt)
		.filter((receipt) => receipt.status === "failure");
	expect(failures.map((receipt) => receipt.scheduleId)).toEqual([
		"support-maintenance",
		"billing-and-gateway-cost",
	]);
	expect(JSON.stringify(errorLog.mock.calls)).not.toContain(secret);
	expect(runWorkstationLeaseReaperTick).toHaveBeenCalledBefore(
		runWorkstationComputeMeteringTick,
	);
});

it("records a failed health receipt when workflow creation rejects", async () => {
	const env = await postgresEnv({
		TEDIX_FLEET_AUTHORITY_MODE: "co-located",
		TEDI_MCP_ACCESS_HEALTH_WORKFLOW: {
			create: vi.fn().mockRejectedValue(new Error("workflow unavailable")),
		} as CloudflareEnv["TEDI_MCP_ACCESS_HEALTH_WORKFLOW"],
	});
	await withCoreStore(env, () =>
		fire(MAINTENANCE_TRIGGER, Date.UTC(2026, 11, 18, 0, 25), env),
	);
	expect(recordPlatformCronExecutionFinish).toHaveBeenCalledExactlyOnceWith(
		expect.anything(),
		expect.objectContaining({
			scheduleId: "tedi-mcp-access-health",
			status: "failure",
		}),
	);
});
