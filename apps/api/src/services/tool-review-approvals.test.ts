import { afterEach, expect, it, vi } from "vite-plus/test";
import { verifyFirstPartyToolRelease } from "./first-party-tool-release";

afterEach(() => vi.unstubAllGlobals());
it("requires a fixed host, platform token and a deployed main ancestor before bypassing review", async () => {
	const sha = "a".repeat(40);
	const health = vi.fn(async (_request: Request) =>
		Response.json({ deployedSha: sha }),
	);
	const github = vi.fn(async (_url: string) =>
		Response.json({ status: "ahead", merge_base_commit: { sha } }),
	);
	vi.stubGlobal("fetch", github);
	const env = {
		CMS: { fetch: health },
		PLATFORM_SERVICE_TOKEN: "platform-token",
	};
	const endpoint = "https://builder.tedix.dev/mcp";
	expect(await verifyFirstPartyToolRelease(endpoint, env)).toEqual({
		mcpServerUrl: endpoint,
		deployedSha: sha,
	});
	expect(new URL(github.mock.calls[0]![0]).searchParams.get("per_page")).toBe(
		"1",
	);
	const request = health.mock.calls[0]?.[0] as Request | undefined;
	expect(request?.headers.get("Authorization")).toBe("Bearer platform-token");
	github.mockResolvedValueOnce(
		Response.json({
			status: "diverged",
			merge_base_commit: { sha: "b".repeat(40) },
		}),
	);
	expect(await verifyFirstPartyToolRelease(endpoint, env)).toBeUndefined();
	health.mockClear();
	github.mockClear();
	expect(
		await verifyFirstPartyToolRelease("https://upstream.example/mcp", env),
	).toBeUndefined();
	expect(
		await verifyFirstPartyToolRelease(endpoint, {
			...env,
			PLATFORM_SERVICE_TOKEN: undefined,
		}),
	).toBeUndefined();
	expect(health).not.toHaveBeenCalled();
	expect(github).not.toHaveBeenCalled();
});

it("cancels an oversized compare response before parsing it", async () => {
	const sha = "a".repeat(40);
	const cancel = vi.fn();
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			const json = JSON.stringify({
				status: "ahead",
				merge_base_commit: { sha },
			});
			controller.enqueue(
				new TextEncoder().encode(json.padEnd(1024 * 1024 + 1)),
			);
			// Leave the stream open so reading through EOF would hang.
		},
		cancel,
	});
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(body)),
	);
	expect(
		await verifyFirstPartyToolRelease("https://builder.tedix.dev/mcp", {
			CMS: { fetch: async () => Response.json({ deployedSha: sha }) },
			PLATFORM_SERVICE_TOKEN: "platform-token",
		}),
	).toBeUndefined();
	expect(cancel).toHaveBeenCalledOnce();
});
