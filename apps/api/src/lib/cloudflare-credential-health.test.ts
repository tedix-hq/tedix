import { describe, expect, it } from "vite-plus/test";
import type { GatewayIngestionResult } from "../jobs/gateway-cost-ingestion";
import {
	classifyCloudflareCredentialProbe,
	CLOUDFLARE_CREDENTIAL_REMEDIATION_URL,
} from "./cloudflare-credential-health";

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
});
