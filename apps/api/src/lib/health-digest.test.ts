import {
	listOpenAlertStates,
	markAlertsResolved,
	recordAlertState,
} from "@tedix/db/queries/ops-alert-state";
import { expect, it, vi } from "vite-plus/test";
import { runPlatformHealthDigest } from "./health-digest";
import { sendOpsAlert } from "./ops-alert-egress";

vi.mock("./fleet-authority", () => ({
	assertFleetAuthorityAvailable: vi.fn(),
	resolveFleetAuthorityDb: vi.fn(),
}));
vi.mock("../integrations/graph-db/client", () => ({
	getGraphDbSecrets: () => null,
}));
vi.mock("./health-digest-conditions", () => ({
	collectHealthConditions: async () => [],
}));
vi.mock(
	"@tedix/db/queries/billing/cloudflare-costs",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/billing/cloudflare-costs")
		>()),
		listCloudflareDailyCosts: async () => [],
	}),
);
vi.mock("@tedix/db/queries/billing/provider-pricing-health", () => ({
	getRecentProviderPricingHealth: async () => ({ affectedRows: 0 }),
}));
vi.mock("@tedix/db/queries/billing/provider-attribution-health", () => ({
	getRecentProviderAttributionHealth: async () => ({
		unattributedRows: 0,
		relationshipUnprovenRows: 0,
		expiredObservedRows: 0,
		expiredSettledRows: 0,
	}),
}));
vi.mock("@tedix/db/queries/billing/unreserved-token-calls", () => ({
	readUnreservedTokenCallTotals: async () => {
		throw new Error("unreserved query failed");
	},
}));
vi.mock("@tedix/db/queries/billing/gateway-reconciliation", () => ({
	getLatestGatewayReconciliation: async () => {
		throw new Error("gateway reconciliation query failed");
	},
}));
vi.mock("@tedix/db/queries/ops-alert-state", () => ({
	listOpenAlertStates: vi.fn(),
	markAlertsResolved: vi.fn(),
	recordAlertState: vi.fn(),
}));
vi.mock("./ops-alert-egress", () => ({
	sendOpsAlert: vi.fn(),
}));

it("shows stored billing alerts as unavailable when their detectors fail", async () => {
	const firstSeenAt = "2026-12-18T08:00:00.000Z";
	const openState = {
		severity: "P2",
		metricBucket: "1",
		status: "open",
		firstSeenAt,
		lastSeenAt: firstSeenAt,
		lastNotifiedAt: firstSeenAt,
		notifyCount: 1,
		createdAt: firstSeenAt,
		updatedAt: firstSeenAt,
	};
	vi.mocked(listOpenAlertStates).mockResolvedValue([
		{
			...openState,
			conditionKey: "billing-unreserved-unexplained",
			detail: "Unexplained token calls",
		},
		{
			...openState,
			conditionKey: "billing-gateway-drift:openai",
			detail: "Gateway drift for openai",
		},
	]);
	vi.mocked(sendOpsAlert).mockResolvedValue({
		emailed: true,
		webhookPosted: false,
	});

	await runPlatformHealthDigest({} as CloudflareEnv, {
		scheduledTimeMs: Date.parse("2026-12-21T08:00:00.000Z"),
	});

	const digest = vi.mocked(sendOpsAlert).mock.calls[0]?.[1];
	expect(digest?.text).toContain("STILL OPEN:");
	expect(digest?.text).toContain(
		"Unreserved token call evidence source unavailable; still unresolved (current status unknown): Unexplained token calls",
	);
	expect(digest?.text).toContain(
		"Gateway reconciliation evidence source unavailable; still unresolved (current status unknown): Gateway drift for openai",
	);
	expect(recordAlertState).not.toHaveBeenCalled();
	expect(markAlertsResolved).not.toHaveBeenCalled();
});
