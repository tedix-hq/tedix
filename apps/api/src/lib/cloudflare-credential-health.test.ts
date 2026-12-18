import type { DbClient } from "@tedix/db/client";
import {
	getAlertState,
	recordAlertState,
} from "@tedix/db/queries/ops-alert-state";
import type { OpsAlertStateRow } from "@tedix/db/schema/ops-alert-state";
import { describe, expect, it, vi } from "vite-plus/test";
import type { GatewayIngestionResult } from "../jobs/gateway-cost-ingestion";
import {
	classifyCloudflareCredentialProbe,
	CLOUDFLARE_CREDENTIAL_REMEDIATION_URL,
	reconcileCloudflareCredentialFinding,
} from "./cloudflare-credential-health";
import { sendOpsAlert } from "./ops-alert-egress";

vi.mock("@tedix/db/queries/ops-alert-state", () => ({
	getAlertState: vi.fn(),
	markAlertsResolved: vi.fn(),
	recordAlertState: vi.fn(),
}));
vi.mock("./ops-alert-egress", () => ({
	sendOpsAlert: vi.fn(),
}));

function result(
	gatewayId: GatewayIngestionResult["gatewayId"],
	failure: string | null,
): GatewayIngestionResult {
	return { gatewayId, failure, ingested: 0, skipped: 0 };
}

describe("Cloudflare credential health", () => {
	it("classifies account-path and token failures without retaining raw errors", () => {
		const probe = classifyCloudflareCredentialProbe([
			result(
				"test-llm-gateway",
				"7003: route missing for account secret-value-that-must-not-survive",
			),
			result("default", "9106: Authentication failed token=also-secret"),
		]);
		expect(probe).toMatchObject({
			status: "firing",
			finding: {
				workerName: "tedix-api",
				bindingNames: ["CF_ACCOUNT_ID", "CF_AI_GATEWAY_TOKEN"],
				gatewayIds: ["default", "test-llm-gateway"],
				remediationUrl: CLOUDFLARE_CREDENTIAL_REMEDIATION_URL,
			},
		});
		if (probe.status !== "firing") throw new Error("expected finding");
		expect(probe.finding.detail).not.toContain("secret-value");
		expect(probe.finding.detail).not.toContain("also-secret");
	});

	it("retries an undelivered alert on the next run", async () => {
		let stored: OpsAlertStateRow | null = null;
		vi.mocked(getAlertState).mockImplementation(async () => stored);
		vi.mocked(recordAlertState).mockImplementation(async (_db, row) => {
			stored = row as OpsAlertStateRow;
		});
		vi.mocked(sendOpsAlert)
			.mockResolvedValueOnce({ emailed: false, webhookPosted: false })
			.mockResolvedValueOnce({ emailed: false, webhookPosted: true });
		const db = {} as DbClient;
		const env = {} as CloudflareEnv;
		const failing = [result("default", "9106: Authentication failed")];

		await reconcileCloudflareCredentialFinding(db, env, failing, "T1");
		expect(stored).toMatchObject({ lastNotifiedAt: null, notifyCount: 0 });

		await reconcileCloudflareCredentialFinding(db, env, failing, "T2");
		expect(sendOpsAlert).toHaveBeenCalledTimes(2);
		expect(stored).toMatchObject({
			firstSeenAt: "T1",
			lastNotifiedAt: "T2",
			notifyCount: 1,
		});

		await reconcileCloudflareCredentialFinding(db, env, failing, "T3");
		expect(sendOpsAlert).toHaveBeenCalledTimes(2);
	});
});
