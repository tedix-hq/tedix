import { describe, expect, it, vi } from "vite-plus/test";
import { handleKernelVoiceInput } from "./voice-input-route";
import { handleKernelVoiceCall } from "./voice-route";
import { mintKernelWsToken } from "./ws-token";
const membership = vi.hoisted(() =>
	vi.fn<() => Promise<boolean | null>>(async () => true),
);
vi.mock("./voice-membership", () => ({ hasActiveVoiceMembership: membership }));
const ORG = "11111111-2222-3333-4444-555555555555",
	KEY = "test-key";

function scopedToken() {
	return mintKernelWsToken({
		organizationId: ORG,
		descopeUserId: "user",
		platformServiceToken: KEY,
	});
}

describe.each([
	{
		path: "call",
		handle: handleKernelVoiceCall,
		binding: "KERNEL_VOICE",
		target: ":home:main",
	},
	{
		path: "input",
		handle: handleKernelVoiceInput,
		binding: "KERNEL_VOICE_INPUT",
		target: ":dictation",
	},
])("voice/$path", ({ path, handle, binding, target }) => {
	const endpoint = `https://api.tedix.dev/kernel/voice/${path}`;
	function capturingEnv() {
		const captured: { request?: Request; name?: string } = {};
		const fetch = vi.fn(async (request: Request) => {
			captured.request = request;
			return new Response(null);
		});
		const env = {
			PLATFORM_SERVICE_TOKEN: KEY,
			[binding]: {
				idFromName: (name: string) => {
					captured.name = name;
					return name;
				},
				get: () => ({ fetch }),
			},
		} as unknown as CloudflareEnv;
		return { env, captured, fetch };
	}

	it("refuses a valid scoped token after suspension before forwarding the socket", async () => {
		const { env, fetch } = capturingEnv();
		const { token } = await scopedToken();
		membership.mockResolvedValueOnce(false);
		const response = await handle(
			new Request(endpoint, {
				headers: { Upgrade: "websocket", Authorization: `Bearer ${token}` },
			}),
			env,
		);
		expect(response.status).toBe(403);
		expect(fetch).not.toHaveBeenCalled();
	});
	it("answers 503 without forwarding when membership cannot be read", async () => {
		const { env, fetch } = capturingEnv();
		const { token } = await scopedToken();
		membership.mockResolvedValueOnce(null);
		const response = await handle(
			new Request(endpoint, {
				headers: { Upgrade: "websocket", Authorization: `Bearer ${token}` },
			}),
			env,
		);
		expect(response.status).toBe(503);
		expect(fetch).not.toHaveBeenCalled();
	});
	it.each(["", "?jwt=secret", "?token=secret"])(
		"does not forward before authentication: %s",
		async (suffix) => {
			const { env, fetch, captured } = capturingEnv();
			expect(
				(
					await handle(
						new Request(endpoint + suffix, {
							headers: {
								Upgrade: "websocket",
								"X-Kernel-Organization-Id": ORG,
								"X-Kernel-Descope-User-Id": "spoofed",
							},
						}),
						env,
					)
				).status,
			).toBe(401);
			expect(fetch).not.toHaveBeenCalled();
			expect(captured.name).toBeUndefined();
		},
	);
	it("forwards the canonical identity and replaces spoofed headers", async () => {
		const { env, fetch, captured } = capturingEnv();
		const { token } = await scopedToken();
		await handle(
			new Request(endpoint, {
				headers: {
					Upgrade: "websocket",
					Authorization: `Bearer ${token}`,
					"X-Kernel-Organization-Id": "spoofed-org",
					"X-Kernel-Descope-User-Id": "spoofed-user",
				},
			}),
			env,
		);
		expect(fetch).toHaveBeenCalledOnce();
		expect(captured.name).toBe(ORG + target);
		expect(captured.request?.headers.get("X-Kernel-Organization-Id")).toBe(ORG);
		expect(captured.request?.headers.get("X-Kernel-Descope-User-Id")).toBe(
			"user",
		);
		expect(
			new URL(captured.request!.url).searchParams.get("organization"),
		).toBe(ORG);
	});

	it("does not forward a scoped token to a different organization", async () => {
		const { env, fetch, captured } = capturingEnv();
		const { token } = await scopedToken();
		const response = await handle(
			new Request(endpoint + "?organization=other", {
				headers: { Upgrade: "websocket", Authorization: `Bearer ${token}` },
			}),
			env,
		);
		expect(response.status).toBe(403);
		expect(fetch).not.toHaveBeenCalled();
		expect(captured.name).toBeUndefined();
	});
});
