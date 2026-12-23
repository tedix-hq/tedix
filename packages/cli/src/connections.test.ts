import { expect, spyOn, test } from "bun:test";
import { runConnectionsCommand } from "./connections";
import { summarizeConnections } from "./connections-format";

test("connections list omits unconnected apps and shows expired accounts before connected ones", () => {
	const provider = { appId: "google-gmail", name: "Google Gmail OAuth" };
	const entries = summarizeConnections([
		{
			provider: { appId: "slack", name: "Slack OAuth" },
			accountState: "missing",
			connection: null,
			referencesComplete: true,
		},
		{
			provider,
			accountState: "present",
			accountEmail: "a@example.com",
			connection: { status: "connected" },
			referencesComplete: true,
			references: [
				{ appId: "x", upstreamHealth: { lastSuccessAt: "2026-02-01" } },
				{ appId: "y" },
				{ appId: "x", upstreamHealth: { lastSuccessAt: "2026-01-01" } },
			],
		},
		{
			provider,
			accountState: "expired",
			connectionInstanceId: "11111111-1111-4111-8111-111111111111",
			instanceLabel: "Work",
			connection: { status: "expired" },
			referencesComplete: false,
		},
	]);
	expect(entries).toMatchObject([
		{ account: "Work", status: "Sign-in expired" },
		{
			account: "a@example.com",
			status: "Connected",
			usedByApps: 2,
			lastUsedAt: "2026-02-01",
		},
	]);
});

test("connections accounts gives update guidance when an expected field is missing", async () => {
	const stderr = spyOn(console, "error").mockImplementation(() => {});
	try {
		const exitCode = await runConnectionsCommand({
			client: {
				runCode: async () => ({
					organizationId: "11111111-1111-4111-8111-111111111111",
					accounts: [],
					hasMore: false,
					inventoryStatus: "complete",
				}),
			},
			json: true,
			positionals: ["accounts"],
		});
		expect(exitCode).toBe(1);
		expect(stderr).toHaveBeenCalledWith(
			expect.stringContaining("verificationComplete"),
		);
		expect(stderr).toHaveBeenCalledWith(
			expect.stringContaining("tedix update"),
		);
	} finally {
		stderr.mockRestore();
	}
});
