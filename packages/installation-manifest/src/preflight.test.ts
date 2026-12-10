import { describe, expect, test } from "bun:test";
import { developerInstallationManifest } from "./developer-example";
import { preflightCloudflareAccount } from "./preflight";

const ACCOUNT_ID = "example-cloudflare-account";
const ZONE_ID = "example-cloudflare-zone";

interface RecordedRequest {
	url: string;
	method: string;
}

function jsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function fakeCloudflare(
	overrides: Record<string, () => Response> = {},
	requests: RecordedRequest[] = [],
): typeof fetch {
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		requests.push({ url, method: init?.method ?? "GET" });
		const path = new URL(url).pathname + new URL(url).search;
		for (const [suffix, respond] of Object.entries(overrides)) {
			if (path.includes(suffix)) return respond();
		}
		if (path === `/client/v4/zones/${ZONE_ID}`) {
			return jsonResponse(200, {
				success: true,
				result: {
					name: "example.invalid",
					account: { id: ACCOUNT_ID },
				},
			});
		}
		return jsonResponse(200, { success: true, result: [] });
	}) as typeof fetch;
}

describe("preflightCloudflareAccount", () => {
	test("passes when every probe answers and never issues a non-GET request", async () => {
		const requests: RecordedRequest[] = [];
		const report = await preflightCloudflareAccount({
			manifest: developerInstallationManifest,
			apiToken: "test-token",
			fetchImplementation: fakeCloudflare({}, requests),
		});
		expect(report.ok).toBe(true);
		expect(report.mutationAllowed).toBe(true);
		expect(requests.every((request) => request.method === "GET")).toBe(true);
	});

	test("fresh-account certification fails before mutation when prior workers exist", async () => {
		const manifest = structuredClone(
			developerInstallationManifest,
		) as unknown as {
			cloudflare: { accounts: Array<{ freshAccount?: boolean }> };
		};
		manifest.cloudflare.accounts[0]!.freshAccount = true;
		const requests: RecordedRequest[] = [];
		const report = await preflightCloudflareAccount({
			manifest,
			apiToken: "test-token",
			fetchImplementation: fakeCloudflare(
				{
					"/workers/scripts": () =>
						jsonResponse(200, {
							success: true,
							result: [{ id: "old-worker" }],
						}),
				},
				requests,
			),
		});

		expect(report.ok).toBe(false);
		expect(report.mutationAllowed).toBe(false);
		expect(
			report.checks.find(
				(check) => check.id === "freshness:developer-account:workers-scripts",
			),
		).toMatchObject({
			status: "error",
			detail:
				"fresh-account certification requires no existing Worker scripts; found at least 1",
		});
		expect(requests.every((request) => request.method === "GET")).toBe(true);
	});
});
