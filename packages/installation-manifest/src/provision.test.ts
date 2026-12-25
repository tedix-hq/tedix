import { describe, expect, test } from "bun:test";
import { developerInstallationManifest } from "./developer-example";
import {
	provisionCloudflareResources,
	ProvisioningRefusedError,
} from "./provision";

const ACCOUNT_ID = "example-cloudflare-account";
const ZONE_ID = "example-cloudflare-zone";

interface RecordedRequest {
	url: string;
	method: string;
	body?: unknown;
}

function jsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

/**
 * Fake Cloudflare API: preflight probes and zone reads succeed, resource
 * existence checks report nothing present, creates succeed. Overrides match
 * by first path substring hit, keyed on `METHOD path-fragment`.
 */
function fakeCloudflare(
	overrides: Record<string, (request: RecordedRequest) => Response> = {},
	requests: RecordedRequest[] = [],
): typeof fetch {
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		const body =
			typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
		const request: RecordedRequest = { url, method, body };
		requests.push(request);
		const path = new URL(url).pathname + new URL(url).search;
		for (const [key, respond] of Object.entries(overrides)) {
			const spaceIndex = key.indexOf(" ");
			const wantMethod = key.slice(0, spaceIndex);
			const fragment = key.slice(spaceIndex + 1);
			if (method === wantMethod && path.includes(fragment)) {
				return respond(request);
			}
		}
		if (path === `/client/v4/zones/${ZONE_ID}`) {
			return jsonResponse(200, {
				success: true,
				result: { name: "example.invalid", account: { id: ACCOUNT_ID } },
			});
		}
		if (method === "POST" && path.includes("/d1/database")) {
			return jsonResponse(200, {
				success: true,
				result: { uuid: "created-d1-uuid", name: body?.name },
			});
		}
		if (method === "POST" && path.includes("/storage/kv/namespaces")) {
			return jsonResponse(200, {
				success: true,
				result: { id: "created-kv-id", title: body?.title },
			});
		}
		if (method === "POST") {
			return jsonResponse(200, { success: true, result: {} });
		}
		if (
			method === "GET" &&
			(path.includes("/r2/buckets/") ||
				path.includes("/vectorize/v2/indexes/") ||
				path.includes("/storage/kv/namespaces/"))
		) {
			// Specific-resource existence probes: nothing exists yet. The
			// capability preflight uses the LIST forms, which stay 200 below.
			return jsonResponse(404, {
				success: false,
				errors: [{ code: 10006, message: "not found" }],
			});
		}
		return jsonResponse(200, { success: true, result: [] });
	}) as typeof fetch;
}

describe("provisionCloudflareResources", () => {
	test("plan mode is strictly read-only", async () => {
		const requests: RecordedRequest[] = [];
		const report = await provisionCloudflareResources({
			manifest: developerInstallationManifest,
			apiToken: "test-token",
			fetchImplementation: fakeCloudflare({}, requests),
		});
		expect(report.mode).toBe("plan");
		expect(report.ok).toBe(true);
		expect(requests.every((request) => request.method === "GET")).toBe(true);
	});

	test("adopts existing resources instead of recreating them", async () => {
		const report = await provisionCloudflareResources({
			manifest: developerInstallationManifest,
			apiToken: "test-token",
			mode: "apply",
			fetchImplementation: fakeCloudflare({
				"GET /d1/database?name=": () =>
					jsonResponse(200, {
						success: true,
						result: [{ name: "acme-developer-logs", uuid: "existing-d1-uuid" }],
					}),
			}),
		});
		const database = report.entries.find(
			(entry) => entry.id === "logs-database",
		);
		expect(database?.action).toBe("adopted");
	});

	test("refuses before mutation when the preflight fails", async () => {
		const requests: RecordedRequest[] = [];
		await expect(
			provisionCloudflareResources({
				manifest: developerInstallationManifest,
				apiToken: "test-token",
				mode: "apply",
				fetchImplementation: fakeCloudflare(
					{
						"GET /d1/database?per_page=1": () =>
							jsonResponse(403, {
								success: false,
								errors: [{ code: 10000, message: "Authentication error" }],
							}),
					},
					requests,
				),
			}),
		).rejects.toBeInstanceOf(ProvisioningRefusedError);
		expect(requests.some((request) => request.method !== "GET")).toBe(false);
	});
});
