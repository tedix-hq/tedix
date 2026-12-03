import { exchangeToken } from "@tedix/auth/token-exchange";
import { MCP_MODERN_PROTOCOL_VERSION } from "@tedix/mcp-shared/protocol";
import { describe, expect, it, vi } from "vite-plus/test";
import { handleTediConsole } from "./tedi-console";
const snapshot = {
	tediId: "atlas",
	name: "Atlas <script>",
	readOnly: true,
	workspaces: [
		{
			id: "research",
			name: "Research <img>",
			description: "<script>untrusted</script>",
		},
	],
	outputs: [{ id: "report", title: "Report <script>", kind: "document" }],
};
function api() {
	return {
		fetch: vi.fn(async (request: Request) => {
			expect(request.headers.get("Authorization")).toBe("Bearer tcs_fictional");
			expect(request.headers.get("X-Tedix-Tenant-Id")).toBe("tenant-acme");
			expect(request.headers.get("Cookie")).toBeNull();
			expect(request.headers.get("X-Service-Binding")).toBeNull();
			return Response.json({ json: snapshot });
		}),
	};
}
describe("tedi console browser identity", () => {
	it("does not consume a human console cookie", async () => {
		const binding = api();
		const response = await handleTediConsole(
			new Request("https://acme.os.example/tedi-console", {
				headers: { Cookie: "__Host-tedix-os-session=human" },
			}),
			binding,
			"tenant-acme",
		);
		expect(response.status).toBe(401);
		expect(binding.fetch).not.toHaveBeenCalled();
	});
	it("installs only an explicit restricted credential as a separate HttpOnly host cookie", async () => {
		const response = await handleTediConsole(
			new Request("https://acme.os.example/tedi-console/session", {
				method: "POST",
				headers: {
					Authorization: "Bearer tcs_fictional",
					Cookie: "__Host-tedix-os-session=human",
					"X-Service-Binding": "true",
				},
			}),
			api(),
			"tenant-acme",
		);
		expect(response.status).toBe(303);
		expect(response.headers.get("Set-Cookie")).toBe(
			"__Host-tedix-tedi-console=tcs_fictional; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=300",
		);
		expect(response.headers.get("Location")).toBe("/tedi-console");
	});
	it("renders escaped read-only data and revalidates the credential at the API", async () => {
		const binding = api();
		const response = await handleTediConsole(
			new Request("https://acme.os.example/tedi-console?workspace=research", {
				headers: {
					Cookie:
						"__Host-tedix-tedi-console=tcs_fictional; __Host-tedix-os-session=human",
				},
			}),
			binding,
			"tenant-acme",
		);
		expect(response.status).toBe(200);
		const html = await response.text();
		expect(html).toContain("Read-only");
		expect(html).toContain("&lt;script&gt;");
		expect(html).not.toContain("<script>");
		expect(binding.fetch).toHaveBeenCalledTimes(1);
	});
	it("fails closed on tenant refusal and rejects write methods", async () => {
		const binding = {
			fetch: vi.fn(async () =>
				Response.json({ json: { code: "FORBIDDEN" } }, { status: 403 }),
			),
		};
		expect(
			(
				await handleTediConsole(
					new Request("https://other.os.example/tedi-console", {
						headers: { Cookie: "__Host-tedix-tedi-console=tcs_fictional" },
					}),
					binding,
					"tenant-other",
				)
			).status,
		).toBe(403);
		expect(
			(
				await handleTediConsole(
					new Request("https://acme.os.example/tedi-console", {
						method: "POST",
					}),
					binding,
					"tenant-acme",
				)
			).status,
		).toBe(405);
	});
});

describe("agent Workspace checks", () => {
	const workspaceId = "11111111-1111-4111-8111-111111111111";
	const executionId = "22222222-2222-4222-8222-222222222222";
	const audience = "https://acme-unified.mcp.tedix.dev/mcp";
	const scope = ["mcp:apps.read"];
	const viewUrl = `https://acme.os.tedix.dev/tedi-console?workspace=${workspaceId}`;
	const result = {
		structuredContent: {
			executionId,
			result: {
				workspace: {
					id: workspaceId,
					organizationId: "acme-org",
					name: "Research <script>",
					description: null,
				},
				documents: [{ title: "Research notes", kind: "document" }],
				moreDocuments: false,
			},
		},
	};

	async function agentToken(organizationId = "acme-org") {
		return (
			await exchangeToken({
				secret: "fictional signing key for the agent check tests",
				subject: {
					sub: "external-agent-session:agent-session",
					organizationId,
					scopes: scope,
					expiresAt: Math.floor(Date.now() / 1000) + 300,
				},
				actor: "external-agent:agent",
				audience,
				allowedAudiences: [audience],
				requestedScopes: scope,
				consentedScopes: scope,
				actorEntitlement: scope,
			})
		).token;
	}

	it("uses only the agent bearer for fixed Workspace reads and renders an uncached, cookieless page", async () => {
		const token = await agentToken();
		const service = {
			fetch: vi.fn(async (request: Request) => {
				expect(request.url).toBe(audience);
				expect(request.redirect).toBe("manual");
				expect(request.headers.get("Authorization")).toBe(`Bearer ${token}`);
				expect(request.headers.get("Cookie")).toBeNull();
				expect(request.headers.get("X-Service-Binding")).toBeNull();
				const body = (await request.json()) as {
					id: number;
					method: string;
					params: { name: string; arguments: { code: string } };
				};
				if (body.method === "server/discover")
					return Response.json({
						id: body.id,
						result: { supportedVersions: [MCP_MODERN_PROTOCOL_VERSION] },
					});
				expect(body.method).toBe("tools/call");
				expect(body.params.name).toBe("code");
				expect(body.params.arguments.code.match(/os\.\w+/g)).toEqual([
					"os.get_os_workspace",
					"os.list_os_outputs",
				]);
				expect(body.params.arguments.code).toContain(workspaceId);
				return Response.json({ id: body.id, result });
			}),
		};
		const human = api();
		const response = await handleTediConsole(
			new Request(`${viewUrl}&tool=delete_os_workspace`, {
				headers: {
					Authorization: `Bearer ${token}`,
					Cookie: "__Host-tedix-os-session=human",
					"X-Service-Binding": "true",
				},
			}),
			human,
			"tenant-acme",
			{ service, tenantSlug: "acme", organizationId: "acme-org" },
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe("private, no-store");
		expect(response.headers.get("Set-Cookie")).toBeNull();
		const html = await response.text();
		expect(html).toContain(`data-gateway-execution="${executionId}"`);
		expect(html).toContain("Research &lt;script&gt;");
		expect(html).toContain("Research notes");
		expect(html).not.toContain(token);
		expect(service.fetch).toHaveBeenCalledTimes(2);
		expect(human.fetch).not.toHaveBeenCalled();
	});

	it("rejects a human credential, a different organization and mutation requests before reaching the gateway", async () => {
		const service = { fetch: vi.fn() };
		const gateway = { service, tenantSlug: "acme", organizationId: "acme-org" };
		const validToken = await agentToken();
		for (const [method, token, status] of [
			["GET", "human-jwt", 401],
			["GET", await agentToken("other-org"), 401],
			["POST", validToken, 405],
		] as const) {
			const response = await handleTediConsole(
				new Request(viewUrl, {
					method,
					headers: { Authorization: `Bearer ${token}` },
				}),
				api(),
				"tenant-acme",
				gateway,
			);
			expect(response.status).toBe(status);
		}
		expect(service.fetch).not.toHaveBeenCalled();
	});

	it("does not render a credential the gateway refuses", async () => {
		const service = {
			fetch: vi.fn(async () => new Response(null, { status: 401 })),
		};
		const response = await handleTediConsole(
			new Request(viewUrl, {
				headers: { Authorization: `Bearer ${await agentToken()}` },
			}),
			api(),
			"tenant-acme",
			{ service, tenantSlug: "acme", organizationId: "acme-org" },
		);
		expect(response.status).toBe(401);
		expect(await response.text()).not.toContain(workspaceId);
	});

	it("does not forward credentials to a redirect target", async () => {
		const service = {
			fetch: vi.fn(async (request: Request) => {
				expect(request.url).toBe(audience);
				expect(request.redirect).toBe("manual");
				return Response.redirect("https://other.example/mcp", 307);
			}),
		};
		const response = await handleTediConsole(
			new Request(viewUrl, {
				headers: { Authorization: `Bearer ${await agentToken()}` },
			}),
			api(),
			"tenant-acme",
			{ service, tenantSlug: "acme", organizationId: "acme-org" },
		);
		expect(service.fetch).toHaveBeenCalledOnce();
		expect(response.status).toBe(503);
		expect(response.headers.get("Location")).toBeNull();
	});
});
