import { describe, expect, spyOn, test } from "bun:test";
import { runConnectionsCommand } from "./connections";
import { summarizeConnections } from "./connections-format";

const provider = { appId: "google-gmail", name: "Google Gmail OAuth" };

describe("connections list", () => {
	test("keeps accounts the person has, with OS wording, and drops unconnected apps", () => {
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
					{ appId: "x", upstreamHealth: { lastSuccessAt: "2026-01-01" } },
					{ appId: "x", upstreamHealth: { lastSuccessAt: "2026-02-01" } },
					{ appId: "y" },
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
		expect(entries.map((e) => [e.app, e.account, e.status])).toEqual([
			["Gmail", "Work", "Sign-in expired"],
			["Gmail", "a@example.com", "Connected"],
		]);
		expect(entries[1]).toMatchObject({
			usedByApps: 2,
			lastUsedAt: "2026-02-01",
		});
	});

	test("rejects an unknown verb", async () => {
		expect(
			await runConnectionsCommand({
				client: { runCode: async () => null },
				json: false,
				positionals: ["remove"],
			}),
		).toBe(2);
	});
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
		expect(stderr.mock.calls).toEqual([
			[
				"The connected accounts response is not what this CLI expects: verificationComplete is missing. The server may be newer than this CLI; run `tedix update` and retry.",
			],
		]);
	} finally {
		stderr.mockRestore();
	}
});
