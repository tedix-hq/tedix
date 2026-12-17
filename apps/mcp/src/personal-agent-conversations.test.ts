import { ORPCError } from "@orpc/client";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { handlePersonalAgentConversations } from "./personal-agent-conversations";
const apiFetch = vi.fn<(request: Request) => Promise<Response>>();
const base = "https://public.example/mcp/poppy/conversations";
const invoke = (request: Request) =>
	handlePersonalAgentConversations({
		request,
		appId: "app",
		organizationId: "org",
		env: { API_SERVICE: { fetch: apiFetch } } as unknown as CloudflareEnv,
	});
beforeEach(() => {
	apiFetch.mockReset();
	apiFetch.mockImplementation(async () =>
		Response.json({
			json: { httpStatus: 201, body: { conversation_id: "conversation" } },
		}),
	);
});
it("forwards protocol input with a private response and no owner cookies or bearer", async () => {
	const response = await invoke(
		new Request(base, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Poppy-Session": "fictional-proof",
				"Poppy-Version": "1.0",
				Cookie: "owner=private",
				Authorization: "Bearer private",
			},
			body: JSON.stringify({
				id: "request",
				message: { author: { type: "agent" }, text: "Hi" },
			}),
		}),
	);
	expect(response.status).toBe(201);
	expect(response.headers.get("Cache-Control")).toContain("no-store");
	expect(await response.json()).toEqual({ conversation_id: "conversation" });
	expect(apiFetch).toHaveBeenCalledTimes(1);
	const [forwarded] = apiFetch.mock.calls[0]!;
	expect(forwarded.url).toBe(
		"https://api/rpc/osTenant/personalAgentConversation",
	);
	const { json } = await forwarded.json<{ json: unknown }>();
	expect(json).toEqual(
		expect.objectContaining({
			appId: "app",
			organizationId: "org",
			sessionToken: "fictional-proof",
			version: "1.0",
		}),
	);
	expect(JSON.stringify(json)).not.toContain("private");
	expect(forwarded.headers.has("Cookie")).toBe(false);
	expect(forwarded.headers.has("Authorization")).toBe(false);
});

it.each([
	{
		failure: "API contract rejection",
		error: new ORPCError("BAD_REQUEST"),
		upstreamStatus: 400,
		status: 400,
		code: "invalid_request",
	},
	{
		failure: "another API client error",
		error: new ORPCError("REQUEST_REJECTED"),
		upstreamStatus: 422,
		status: 400,
		code: "invalid_request",
	},
	{
		failure: "API server error",
		error: new ORPCError("INTERNAL_SERVER_ERROR"),
		upstreamStatus: 500,
		status: 503,
		code: "unavailable",
	},
	{
		failure: "unreachable API",
		error: new TypeError("Failed to fetch"),
		status: 503,
		code: "unavailable",
	},
])(
	"returns $status for $failure",
	async ({ error, upstreamStatus, status, code }) => {
		if (error instanceof ORPCError) {
			apiFetch.mockResolvedValueOnce(
				Response.json({ json: error.toJSON() }, { status: upstreamStatus }),
			);
		} else {
			apiFetch.mockRejectedValueOnce(error);
		}
		const response = await invoke(
			new Request(base, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: "{}",
			}),
		);
		expect(response.status).toBe(status);
		expect(response.headers.get("Cache-Control")).toBe("private, no-store");
		expect(await response.json()).toEqual({ error: code });
	},
);
