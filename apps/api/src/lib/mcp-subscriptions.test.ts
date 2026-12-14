import { describe, expect, it, vi } from "vite-plus/test";
import {
	purgeMcpAggregateCache,
	invalidateMcpSkillDiscovery,
	publishMcpInteractionResponse,
	publishMcpListChangedEvents,
} from "./mcp-subscriptions";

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
	it("retries a transient service failure once", async () => {
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
		let attempts = 0;
		try {
			await publishMcpListChangedEvents(
				makeEnv(async () => {
					attempts++;
					return attempts === 1
						? new Response(null, { status: 503 })
						: Response.json({ ok: true });
				}),
				{ appId: "app-fixture" },
				["notifications/resources/list_changed"],
			);

			expect(attempts).toBe(2);
			expect(warning).not.toHaveBeenCalled();
		} finally {
			warning.mockRestore();
		}
	});

	it("logs the event and final cause after one retry times out", async () => {
		vi.useFakeTimers();
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
		let attempts = 0;
		try {
			const publish = publishMcpListChangedEvents(
				makeEnv(async () => {
					attempts++;
					return new Promise<Response>(() => {});
				}),
				{ appId: "app-fixture" },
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
					appId: "app-fixture",
					appIds: undefined,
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
