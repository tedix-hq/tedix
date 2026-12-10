import { describe, expect, it } from "vite-plus/test";
import type { McpNetworkControlConfig } from "@tedix/api-contract/schemas/mcp-network-security";
import { reconcileMcpGatewayDetections } from "./mcp-network-security";

const observeConfig: McpNetworkControlConfig = {
	provider: "cloudflare_one",
	mode: "observe_only",
	cloudflareAccountId: "account-1",
	cloudflareConnectionId: "cloudflare",
	portalHostnames: ["portal.example.com"],
	directAccessExceptions: [
		{
			hostname: "legacy.example.com",
			reason: "Provider does not support a proxy client",
			expiresAt: "2026-09-01T00:00:00.000Z",
		},
	],
};

const detections = [
	{
		requestId: "portal",
		observedAt: "2026-08-20T12:00:00.000Z",
		destinationUrl: "https://portal.example.com/mcp",
		trafficSource: "mcp_portal" as const,
	},
	{
		requestId: "direct-approved",
		observedAt: "2026-08-20T12:01:00.000Z",
		destinationUrl: "https://github.example.com/mcp/tools/call",
		trafficSource: "device_client" as const,
	},
	{
		requestId: "unknown",
		observedAt: "2026-08-20T12:02:00.000Z",
		destinationUrl: "https://shadow.example.net/mcp",
		trafficSource: "device_client" as const,
	},
	{
		requestId: "exception",
		observedAt: "2026-08-20T12:03:00.000Z",
		destinationUrl: "https://legacy.example.com/mcp",
		trafficSource: "device_client" as const,
	},
];

describe("Cloudflare One MCP reconciliation", () => {
	it("separates unknown servers, approved direct use, portal traffic, and exceptions", () => {
		const result = reconcileMcpGatewayDetections({
			organizationId: "org-1",
			config: observeConfig,
			detections,
			approvedDestinations: [
				{ appSlug: "github", url: "https://github.example.com/mcp" },
			],
			now: new Date("2026-08-20T13:00:00.000Z"),
		});

		expect(result.counts).toEqual({
			approvedPortalRoute: 1,
			approvedServerDirect: 1,
			approvedServerPortalBypass: 0,
			approvedException: 1,
			unknownServer: 1,
		});
		expect(result.findings.map((finding) => finding.disposition)).toEqual([
			"allow",
			"observe",
			"observe",
			"allow",
		]);
	});

	it("turns approved direct use into portal bypass only in portal-only mode", () => {
		const result = reconcileMcpGatewayDetections({
			organizationId: "org-1",
			config: { ...observeConfig, mode: "portal_only" },
			detections: [detections[1]!],
			approvedDestinations: [
				{ appSlug: "github", url: "https://github.example.com/mcp" },
			],
		});
		expect(result.findings[0]).toMatchObject({
			classification: "approved_server_portal_bypass",
			disposition: "block",
		});
	});
});
