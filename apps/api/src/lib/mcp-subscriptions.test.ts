import { describe, expect, it, vi } from "vite-plus/test";
import {
	purgeMcpAggregateCache,
	invalidateMcpSkillDiscovery,
	publishMcpListChangedEvents,
} from "./mcp-cache-invalidation";
import { publishMcpInteractionResponse } from "./mcp-subscription-events";

describe("publishMcpInteractionResponse", () => {
	const input = {
		organizationId: "00000000-0000-4000-8000-000000000001",
		requestId: "00000000-0000-4000-8000-000000000002",
		responseId: "00000000-0000-4000-8000-000000000003",
		respondedAt: "2026-10-05T00:00:00.000Z",
	};

	it("publishes only exact receipt IDs over the trusted binding", async () => {
		let received: Request | undefined;
		const env = makeEnv(async (request) => {
			received = request;
			return Response.json({ ok: true, delivered: 0 });
		});
		const withPrivateFields = {
			...input,
			body: "private answer",
			metadata: { secret: "private" },
		};
		expect(await publishMcpInteractionResponse(env, withPrivateFields)).toBe(
			"accepted",
		);
		expect(received?.url).toBe("https://mcp/__internal/subscriptions/publish");
		expect(received?.headers.get("X-Service-Binding")).toBe("true");
		expect(await received?.json()).toEqual({
			kind: "interaction_response",
			...input,
		});
	});
});

describe("purgeMcpAggregateCache", () => {
	it("uses the service-binding-only aggregate invalidation route", async () => {
		const requests: Array<{ url: string; headers: Headers; body: unknown }> =
			[];
		const env = makeEnv(async (request) => {
			requests.push({
				url: request.url,
				headers: request.headers,
				body: await request.json(),
			});
			return Response.json({ ok: true, r2Deleted: 1 });
		});

		await purgeMcpAggregateCache(env, "tenant-catalog-install");

		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({
			url: "https://mcp/__internal/purge-aggregate-cache",
			body: { reason: "tenant-catalog-install" },
		});
		expect(requests[0].headers.get("X-Service-Binding")).toBe("true");
	});
});

describe("publishMcpListChangedEvents", () => {
	const FIXTURE_APP = {
		id: "app-fixture",
		slug: "fixture",
		primaryDomain: "fixture.example.test",
		customMcpDomain: "mcp.fixture.example.test",
	};

	it("releases each response and waits before retrying a transient failure", async () => {
		vi.useFakeTimers();
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
		let attempts = 0;
		let cancelledBodies = 0;
		const trackedBody = (text: string) =>
			new ReadableStream({
				start(controller) {
					controller.enqueue(new TextEncoder().encode(text));
				},
				cancel() {
					cancelledBodies++;
				},
			});
		const purges: unknown[] = [];
		try {
			const publish = publishMcpListChangedEvents(
				makeEnv(async (request) => {
					if (request.url.includes("/__internal/purge-")) {
						purges.push(await request.json());
						return Response.json({ ok: true });
					}
					attempts++;
					return attempts === 1
						? new Response(trackedBody("busy"), { status: 429 })
						: new Response(trackedBody('{"ok":true}'), { status: 200 });
				}),
				{ apps: [FIXTURE_APP] },
				["notifications/resources/list_changed"],
			);
			await vi.advanceTimersByTimeAsync(199);
			expect(attempts).toBe(1);
			await vi.runAllTimersAsync();
			await publish;

			expect(purges).toEqual([
				{
					appId: "app-fixture",
					appResolutionKeys: [
						"mcp-subdomain:fixture",
						"custom:fixture.example.test",
						"custom:mcp.fixture.example.test",
					],
				},
				{ reason: "inventory-list-changed" },
			]);
			expect(attempts).toBe(2);
			expect(cancelledBodies).toBe(2);
			expect(warning).not.toHaveBeenCalled();
		} finally {
			warning.mockRestore();
			vi.useRealTimers();
		}
	});

	it("does not purge rebuilt tool lists again after the caller purged them", async () => {
		const paths: string[] = [];
		await publishMcpListChangedEvents(
			makeEnv(async (request) => {
				paths.push(new URL(request.url).pathname);
				return Response.json({ ok: true });
			}),
			{ apps: [FIXTURE_APP] },
			["notifications/tools/list_changed"],
			{ aggregatePurged: true },
		);
		expect(paths[0]).toBe("/__internal/purge-discovery-cache");
		expect(paths).not.toContain("/__internal/purge-aggregate-cache");
		expect(paths).toHaveLength(2);
	});

	it("logs the event and final cause after one retry times out", async () => {
		vi.useFakeTimers();
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
		let attempts = 0;
		try {
			const publish = publishMcpListChangedEvents(
				makeEnv(async (request) => {
					if (request.url.includes("/__internal/purge-"))
						return Response.json({ ok: true });
					attempts++;
					return new Promise<Response>(() => {});
				}),
				{ apps: [FIXTURE_APP] },
				["notifications/resources/list_changed"],
			);
			await vi.runAllTimersAsync();
			await publish;

			expect(attempts).toBe(2);
			expect(warning).toHaveBeenCalledExactlyOnceWith(
				"[MCP subscriptions] publish failed",
				{
					event: "mcp.subscription.publish_failed",
					method: "notifications/resources/list_changed",
					appId: undefined,
					appIds: ["app-fixture"],
					attempts: 2,
					cause: "timeout",
				},
			);
		} finally {
			warning.mockRestore();
			vi.useRealTimers();
		}
	});
});

function makeEnv(
	fetchImpl: (req: Request) => Promise<Response>,
): CloudflareEnv {
	return { MCP_SERVICE: { fetch: fetchImpl } } as unknown as CloudflareEnv;
}

it("invalidates only the changed organization through the trusted skill cache route", async () => {
	let received: Request | undefined;
	await invalidateMcpSkillDiscovery(
		makeEnv(async (request) => {
			received = request;
			return Response.json({ ok: true });
		}),
		"fictional-org",
	);
	expect(received?.url).toBe(
		"https://mcp/__internal/invalidate-skill-discovery-cache",
	);
	expect(received?.headers.get("X-Service-Binding")).toBe("true");
	expect(await received?.json()).toEqual({ organizationId: "fictional-org" });
});
