import { AGENT_BROWSER_CHAT_PATH } from "@tedix/api-contract/schemas/agent-browser-chat";
import { exchangeToken } from "@tedix/auth/token-exchange";
import { MCP_MODERN_PROTOCOL_VERSION } from "@tedix/mcp-shared/protocol";
import { describe, expect, it, vi } from "vite-plus/test";
import { WORK_ITEMS } from "../../dev/local-fixtures/work";
import { handleOsRequest } from "../worker";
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

	// The sandbox sends page reads gzip-compressed.
	async function packed(value: unknown) {
		const gzip = await new Response(
			new Blob([JSON.stringify(value)])
				.stream()
				.pipeThrough(new CompressionStream("gzip")),
		).arrayBuffer();
		return { gzipBase64: btoa(String.fromCharCode(...new Uint8Array(gzip))) };
	}

	async function agentToken(organizationId = "acme-org", target = audience) {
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
				audience: target,
				allowedAudiences: [target],
				requestedScopes: scope,
				consentedScopes: scope,
				actorEntitlement: scope,
			})
		).token;
	}

	it("admits only the configured app pages and binding metadata reads under the agent bearer", async () => {
		const organizationId = "55555555-5555-4555-8555-555555555555";
		const appId = "33333333-3333-4333-8333-333333333333";
		const secretId = "44444444-4444-4444-8444-444444444444";
		const adapterId = "test-adapter";
		const token = await agentToken(
			organizationId,
			"https://app-fixture-unified.mcp.tedix.dev/mcp",
		);
		const gateway = vi.fn(async (request: Request) => {
			expect(request.headers.get("Authorization")).toBe(`Bearer ${token}`);
			expect(request.headers.get("Cookie")).toBeNull();
			const body = (await request.json()) as {
				id: number;
				method: string;
				params: { arguments: { code: string } };
			};
			if (body.method === "server/discover")
				return Response.json({
					id: body.id,
					result: { supportedVersions: [MCP_MODERN_PROTOCOL_VERSION] },
				});
			const code = body.params.arguments.code;
			const calls = {
				[`apps.get_apps_by_id_with_tools(${JSON.stringify({ appId })})`]: {
					app: {
						id: appId,
						organizationId,
						name: "Test app",
						slug: "test-app",
						metadata: { credential: "discarded" },
					},
				},
				[`adapter.list_adapters_using_secret(${JSON.stringify({ secretId, secretScope: "app" })})`]:
					{
						adapterIds: [adapterId],
					},
				[`adapter.list_adapter_bindings_by_adapter(${JSON.stringify({ adapterId })})`]:
					{ bindings: [] },
			};
			const result = Object.entries(calls).find(([call]) =>
				code.includes(call),
			)?.[1];
			expect(result).toBeDefined();
			return Response.json({
				id: body.id,
				result: {
					structuredContent: { executionId, result: await packed(result) },
				},
			});
		});
		const api = vi.fn(async () => Response.json({}));
		const env = {
			ASSETS: { fetch: async () => new Response("OS shell") },
			API_SERVICE: { fetch: api },
			MCP_SERVICE: { fetch: gateway },
			TEDIX_AGENT_BROWSER_APP_FIXTURE: JSON.stringify({
				organizationId,
				appId,
				secretIds: [secretId],
				adapterIds: [adapterId],
			}),
		};
		const resolve = async () => ({
			provisioned: true,
			organizationId,
			descopeTenantId: "tenant-acme",
		});
		const call = (
			path: string,
			input?: object,
			fixture = env.TEDIX_AGENT_BROWSER_APP_FIXTURE,
		) =>
			handleOsRequest(
				new Request(`https://app-fixture.os.tedix.dev${path}`, {
					headers: {
						Authorization: `Bearer ${token}`,
						Cookie: "__Host-tedix-os-session=human",
						Accept: input ? "application/json" : "text/html",
					},
					...(input
						? { method: "POST", body: JSON.stringify({ json: input }) }
						: {}),
				}),
				{ ...env, TEDIX_AGENT_BROWSER_APP_FIXTURE: fixture },
				resolve,
			);
		for (const tab of ["settings", "tools"]) {
			const response = await call(`/apps/${appId}/${tab}`);
			expect(response.status).toBe(200);
			expect(response.headers.get("X-Tedix-Gateway-Execution-Id")).toBe(
				executionId,
			);
		}
		const app = await call("/api/rpc/apps/getByIdWithTools", { appId });
		expect(await app.text()).not.toContain("discarded");
		const usagePath = "/api/rpc/adapterBindings/listAdaptersUsingSecret";
		const bindingsPath = "/api/rpc/adapterBindings/listByAdapter";
		expect(
			await (await call(usagePath, { secretId, secretScope: "app" })).json(),
		).toEqual({ json: { adapterIds: [adapterId] } });
		expect(await (await call(bindingsPath, { adapterId })).json()).toEqual({
			json: { bindings: [] },
		});
		gateway.mockClear();
		expect((await call(`/apps/${secretId}/settings`)).status).toBe(403);
		expect((await call(`/apps/${appId}/settings`, undefined, "")).status).toBe(
			403,
		);
		expect(
			(await call("/api/rpc/apps/getByIdWithTools", { appId: secretId }))
				.status,
		).toBe(400);
		expect(
			(await call(usagePath, { secretId, secretScope: "organization" })).status,
		).toBe(400);
		expect(
			(await call(bindingsPath, { adapterId: "other-adapter" })).status,
		).toBe(400);
		expect(
			(await call("/api/rpc/appSecrets/get", { appId, secretId })).status,
		).toBe(403);
		expect((await call("/api/rpc/adapterBindings/set", {})).status).toBe(403);
		expect(gateway).not.toHaveBeenCalled();
		expect(api).not.toHaveBeenCalled();
	});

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

	it("routes only Work reads from a browser agent through the tenant gateway", async () => {
		const token = await agentToken();
		const workItem = WORK_ITEMS[0]!;
		const detail = {
			workItem,
			project: null,
			epics: [],
			comments: [],
			evidence: [],
			evidenceNextCursor: null,
		};
		const list = {
			data: [],
			pagination: { limit: 10, offset: 0, total: 0, hasMore: false },
		};
		const detailJson = JSON.stringify(detail);
		const split = Math.floor(detailJson.length / 2);
		let granted = true;
		const gateway = vi.fn(async (request: Request) => {
			expect(request.url).toBe(audience);
			expect(request.redirect).toBe("manual");
			expect(request.headers.get("Authorization")).toBe(`Bearer ${token}`);
			expect(request.headers.get("Cookie")).toBeNull();
			expect(request.headers.get("X-Tedix-Tenant-Id")).toBeNull();
			const body = (await request.json()) as {
				id: number;
				method: string;
				params: {
					arguments: { code: string };
				};
			};
			if (body.method === "server/discover")
				return Response.json({
					id: body.id,
					result: { supportedVersions: [MCP_MODERN_PROTOCOL_VERSION] },
				});
			const code = body.params.arguments.code;
			const readPage =
				/^async \(\) => await discover\.read_result\((.+)\)$/.exec(code);
			if (readPage) {
				const { handle, offset } = JSON.parse(readPage[1]!);
				expect(handle).toBe(executionId);
				expect([0, split]).toContain(offset);
				const result =
					offset === 0
						? {
								text: detailJson.slice(0, split),
								complete: false,
								nextOffset: split,
							}
						: { text: detailJson.slice(split), complete: true };
				return Response.json({
					id: body.id,
					result: {
						structuredContent: {
							executionId,
							result: {
								handle,
								offset,
								total: detailJson.length,
								...result,
							},
						},
					},
				});
			}
			expect(code).toMatch(
				/^async \(\) => await .*work\.(list_work_items|get_work_items_by_id)\(/,
			);
			const result = code.includes('"pagination.limit"')
				? { pagination: { limit: 1 } }
				: code.includes("get_work_items_by_id")
					? {
							__tedix_result_handle: true,
							handle: executionId,
							total: detailJson.length,
						}
					: (expect(code).toContain('"limit":10'),
						expect(code).not.toContain("description"),
						await packed(list));
			return Response.json({
				id: body.id,
				result: granted
					? { structuredContent: { executionId, result } }
					: { isError: true },
			});
		});
		const humanApi = vi.fn(async () => Response.json({}));
		const env = {
			ASSETS: {
				fetch: async (request: Request) => {
					expect(request.headers.get("Authorization")).toBeNull();
					expect(request.headers.get("Cookie")).toBeNull();
					return new Response("Work shell");
				},
			},
			API_SERVICE: { fetch: humanApi },
			MCP_SERVICE: { fetch: gateway },
		};
		const resolve = async () => ({
			provisioned: true,
			organizationId: "acme-org",
			descopeTenantId: "tenant-acme",
		});
		const call = (path: string, init?: RequestInit, host = "acme") =>
			handleOsRequest(
				new Request(`https://${host}.os.tedix.dev${path}`, {
					...init,
					headers: {
						Authorization: `Bearer ${token}`,
						Cookie: "__Host-tedix-os-session=human",
						...init?.headers,
					},
				}),
				env,
				resolve,
			);
		const shell = await call("/work?tab=planned", {
			headers: { Accept: "text/html" },
		});
		expect(shell.status).toBe(200);
		expect(await shell.text()).toBe("Work shell");
		const status = await call("/auth/session-broker/status");
		expect(status.headers.get("X-Tedix-Gateway-Execution-Id")).toBe(
			executionId,
		);
		expect(await status.json()).toMatchObject({
			authenticated: true,
			subject: "external-agent-session:agent-session",
		});
		const listResponse = await call("/api/rpc/workItems/list", {
			method: "POST",
			body: JSON.stringify({ json: { limit: 100 } }),
		});
		expect(listResponse.status).toBe(200);
		expect(await listResponse.json()).toMatchObject({ json: list });
		const detailInit = {
			method: "POST",
			body: JSON.stringify({ json: { id: workItem.id } }),
		};
		const detailResponse = await call("/api/rpc/workItems/getById", detailInit);
		expect(detailResponse.status).toBe(200);
		expect(await detailResponse.json()).toMatchObject({
			json: { workItem: { id: workItem.id, title: workItem.title } },
		});
		expect(
			(await call("/api/rpc/workItems/create", { method: "POST" })).status,
		).toBe(403);
		for (const path of [
			"/inbox",
			"/work?tab=needs-you&type=decisions",
			"/work?tab=in-progress",
			"/work?tab=planned&tab=needs-you",
			"/work?tab=planned&plan=goals",
		]) {
			expect(
				(await call(path, { headers: { Accept: "text/html" } })).status,
				path,
			).toBe(403);
		}
		expect(
			(await call("/auth/session-broker/status", undefined, "other")).status,
		).toBe(401);
		expect(
			(
				await call("/api/rpc/workItems/getById", {
					method: "POST",
					body: JSON.stringify({
						json: { id: workspaceId, nativeStewardCloseout: {} },
					}),
				})
			).status,
		).toBe(400);
		expect(gateway).toHaveBeenCalledTimes(12);
		granted = false;
		const denied = await call("/api/rpc/workItems/getById", detailInit);
		expect(denied.status).toBe(403);
		expect(await denied.text()).not.toContain(workItem.title);
		expect(humanApi).not.toHaveBeenCalled();
	});

	it("admits Chat through the tenant gateway and refuses agent access outside the allowed paths", async () => {
		const token = await agentToken();
		const turnId = crypto.randomUUID();
		const conversationId = crypto.randomUUID();
		const turn = {
			conversationId,
			turnId,
			status: "finished",
			reply: "Test reply",
			model: null,
		};
		let granted = true;
		const gateway = vi.fn(async (request: Request) => {
			expect(request.url).toBe(audience);
			expect(request.headers.get("Authorization")).toBe(`Bearer ${token}`);
			expect(request.headers.get("Cookie")).toBeNull();
			const body = (await request.json()) as {
				id: number;
				method: string;
				params: { arguments: { code: string } };
			};
			if (body.method === "server/discover")
				return Response.json({
					id: body.id,
					result: { supportedVersions: [MCP_MODERN_PROTOCOL_VERSION] },
				});
			const code = body.params.arguments.code;
			const value = code.startsWith(
				"async () => await home.read_agent_browser_chat(",
			)
				? {
						workspaceId,
						workspaceName: "Chat test",
						turn: code.includes(turnId) ? turn : null,
					}
				: code.startsWith("async () => await home.send_agent_browser_message(")
					? turn
					: code.startsWith("async () => await home.delete_agent_browser_chat(")
						? { deleted: true }
						: undefined;
			expect(value).toBeDefined();
			return Response.json({
				id: body.id,
				result: granted
					? { structuredContent: { executionId, result: value } }
					: { isError: true },
			});
		});
		const humanApi = vi.fn(async () => Response.json({}));
		const assets = vi.fn(async (request: Request) => {
			expect(request.headers.get("Authorization")).toBeNull();
			expect(request.headers.get("Cookie")).toBeNull();
			return new Response("Chat shell");
		});
		const env = {
			ASSETS: { fetch: assets },
			API_SERVICE: { fetch: humanApi },
			MCP_SERVICE: { fetch: gateway },
		};
		const resolve = async () => ({
			provisioned: true,
			organizationId: "acme-org",
			descopeTenantId: "tenant-acme",
		});
		const call = (path: string, method = "GET", data?: object) =>
			handleOsRequest(
				new Request(`https://acme.os.tedix.dev${path}`, {
					method,
					headers: {
						Authorization: `Bearer ${token}`,
						Cookie: "__Host-tedix-os-session=human",
						Accept: "text/html",
					},
					...(data ? { body: JSON.stringify(data) } : {}),
				}),
				env,
				resolve,
			);
		const document = await call("/chat");
		expect(document.status).toBe(200);
		expect(document.headers.get("X-Tedix-Gateway-Execution-Id")).toBe(
			executionId,
		);
		expect(await document.text()).toBe("Chat shell");
		const address = { workspaceId, turnId };
		const sent = await call(AGENT_BROWSER_CHAT_PATH, "POST", {
			...address,
			text: "Check",
		});
		expect(await sent.json()).toEqual(turn);
		const readPath = `${AGENT_BROWSER_CHAT_PATH}?${new URLSearchParams(address)}`;
		const read = await call(readPath);
		expect(await read.json()).toMatchObject({ turn });
		const deletion = await call(AGENT_BROWSER_CHAT_PATH, "DELETE", address);
		expect(await deletion.json()).toEqual({ deleted: true });
		const calls = gateway.mock.calls.length;
		expect(
			(
				await call(AGENT_BROWSER_CHAT_PATH, "POST", {
					...address,
					text: "Check",
					actorId: "human",
				})
			).status,
		).toBe(400);
		expect(
			(await call("/api/rpc/osWorkspaces/conversations/move", "POST", address))
				.status,
		).toBe(403);
		expect(gateway).toHaveBeenCalledTimes(calls);
		granted = false;
		expect((await call(readPath)).status).toBe(403);
		expect((await call("/chat")).status).toBe(403);
		expect(assets).toHaveBeenCalledTimes(1);
		expect(humanApi).not.toHaveBeenCalled();
	});

	it("opens Computers, Limits, Usage and Payments only through the agent's gateway reads", async () => {
		const token = await agentToken();
		const calls: string[] = [];
		const gateway = vi.fn(async (request: Request) => {
			expect(request.headers.get("Authorization")).toBe(`Bearer ${token}`);
			expect(request.headers.get("Cookie")).toBeNull();
			const body = (await request.json()) as {
				id: number;
				method: string;
				params: { arguments: { code: string } };
			};
			if (body.method === "server/discover")
				return Response.json({
					id: body.id,
					result: { supportedVersions: [MCP_MODERN_PROTOCOL_VERSION] },
				});
			const code = body.params.arguments.code;
			calls.push(code);
			const tool = /await (\w+\.\w+)\(/.exec(code)?.[1];
			const result = {
				"os.list_work_apps": { items: [], truncated: false },
				"dispatcher.list_dispatcher_health": {
					reportedAt: new Date().toISOString(),
					data: [],
				},
				"work.list_attempt_projection": {
					data: [],
					nextCursor: null,
					hasMore: false,
				},
				"mcp.list_policies": { policies: [] },
			}[tool ?? ""];
			if (!result)
				return Response.json({ id: body.id, result: { isError: true } });
			return Response.json({
				id: body.id,
				result: {
					structuredContent: { executionId, result: await packed(result) },
				},
			});
		});
		const humanApi = vi.fn(async () => Response.json({}));
		const env = {
			ASSETS: { fetch: async () => new Response("OS shell") },
			API_SERVICE: { fetch: humanApi },
			MCP_SERVICE: { fetch: gateway },
		};
		const resolve = async () => ({
			provisioned: true,
			organizationId: "acme-org",
			descopeTenantId: "tenant-acme",
		});
		const call = (path: string, init?: RequestInit) =>
			handleOsRequest(
				new Request(`https://acme.os.tedix.dev${path}`, {
					...init,
					headers: {
						Authorization: `Bearer ${token}`,
						Cookie: "__Host-tedix-os-session=human",
						...init?.headers,
					},
				}),
				env,
				resolve,
			);
		const html = { headers: { Accept: "text/html" } };
		const usage = await call("/usage", html);
		expect(usage.status).toBe(200);
		expect(usage.headers.get("X-Tedix-Gateway-Execution-Id")).toBe(executionId);
		expect(calls.pop()).toContain(
			'os.list_work_apps({"limit":1,"sidebar":"usage"})',
		);
		expect((await call("/computers/limits?full=true", html)).status).toBe(200);
		expect(
			(await call("/admin/payments?hours=168&status=settled", html)).status,
		).toBe(200);
		expect(calls.pop()).toContain('mcp.list_policies({"limit":1})');
		// oRPC marks an absent input in meta, so this procedure ignores the body.
		const health = await call("/api/rpc/dispatcherHealth/list", {
			method: "POST",
			body: JSON.stringify({ meta: [[1]] }),
		});
		expect(health.status).toBe(200);
		expect(calls.pop()).toContain(
			"providers.map(({ id, name, connected, planUsage })",
		);
		const attempts = await call("/api/rpc/workItems/listAttemptProjection", {
			method: "POST",
			body: JSON.stringify({
				json: { includeLaneState: true, limit: 100 },
			}),
		});
		expect(await attempts.json()).toMatchObject({ json: { data: [] } });
		expect(calls.pop()).toContain(
			'work.list_attempt_projection({"limit":100,"includeLaneState":false})',
		);
		// The gateway's refusal stays a refusal, and writes or other pages never reach it.
		expect(
			(
				await call("/api/rpc/billing/getAgentUsage", {
					method: "POST",
					body: JSON.stringify({ json: { period: "7d" } }),
				})
			).status,
		).toBe(403);
		const before = gateway.mock.calls.length;
		for (const [path, init] of [
			["/api/rpc/workItems/putResourcePool", { method: "POST" }],
			["/api/rpc/mcpPayments/setBudgetPolicy", { method: "POST" }],
			["/api/rpc/mcpPayments/disablePolicy", { method: "POST" }],
			["/api/rpc/mcpPayments/requestBudgetOverride", { method: "POST" }],
			["/api/rpc/billing/getAgentUsage", { method: "GET" }],
			["/admin/payments?status=settled&status=all", html],
			["/admin/payments?tab=accounts", html],
			["/computers?admin=1", html],
			["/computers/other", html],
		] as const)
			expect((await call(path, init)).status, path).toBeGreaterThanOrEqual(403);
		expect(gateway.mock.calls.length).toBe(before);
		expect(humanApi).not.toHaveBeenCalled();
	});

	it("opens a Workspace's Work panel only through the agent's gateway reads", async () => {
		const token = await agentToken();
		const projectId = "33333333-3333-4333-8333-333333333333";
		const calls: string[] = [];
		let organizationId = "acme-org";
		const gateway = vi.fn(async (request: Request) => {
			expect(request.headers.get("Authorization")).toBe(`Bearer ${token}`);
			expect(request.headers.get("Cookie")).toBeNull();
			const body = (await request.json()) as {
				id: number;
				method: string;
				params: { arguments: { code: string } };
			};
			if (body.method === "server/discover")
				return Response.json({
					id: body.id,
					result: { supportedVersions: [MCP_MODERN_PROTOCOL_VERSION] },
				});
			const code = body.params.arguments.code;
			calls.push(code);
			const tool = /await (\w+\.\w+)\(/.exec(code)?.[1];
			const result = {
				"os.get_os_workspace": {
					workspace: {
						id: workspaceId,
						organizationId,
						name: "Engineering",
						description: null,
						status: "active",
						sourceBlueprintId: null,
						sourceBlueprintRevisionId: null,
						sourceBlueprintRevisionNumber: null,
						instantiationPreflight: null,
						rollbackReference: null,
						blueprintDecision: null,
						createdByKind: "user",
						createdById: "user-1",
						createdAt: "2026-11-20T00:00:00.000Z",
						updatedAt: "2026-11-20T00:00:00.000Z",
						visibility: "org",
						ownerUserId: null,
						iconUrl: null,
						defaultTediId: null,
						machineAccess: true,
						highestApprovalMode: "auto",
					},
					url: `https://acme.os.tedix.dev/workspace/${workspaceId}`,
				},
				"work.list_work_items": {
					data: [{ ...WORK_ITEMS[0]!, latestAttempt: null }],
					pagination: { limit: 100, offset: 0, total: 1, hasMore: false },
				},
			}[tool ?? ""];
			if (!result)
				return Response.json({ id: body.id, result: { isError: true } });
			return Response.json({
				id: body.id,
				result: {
					structuredContent: { executionId, result: await packed(result) },
				},
			});
		});
		const humanApi = vi.fn(async () => Response.json({}));
		const env = {
			ASSETS: { fetch: async () => new Response("OS shell") },
			API_SERVICE: { fetch: humanApi },
			MCP_SERVICE: { fetch: gateway },
		};
		const resolve = async () => ({
			provisioned: true,
			organizationId: "acme-org",
			descopeTenantId: "tenant-acme",
		});
		const call = (path: string, init?: RequestInit) =>
			handleOsRequest(
				new Request(`https://acme.os.tedix.dev${path}`, {
					...init,
					headers: {
						Authorization: `Bearer ${token}`,
						Cookie: "__Host-tedix-os-session=human",
						...init?.headers,
					},
				}),
				env,
				resolve,
			);
		const html = { headers: { Accept: "text/html" } };
		const timeline = `/workspace/${workspaceId}?pane=work&workView=timeline&workProject=${projectId}`;
		const shell = await call(timeline, html);
		expect(shell.status).toBe(200);
		expect(await shell.text()).toBe("OS shell");
		expect(calls.pop()).toContain(
			`os.get_os_workspace({"workspaceId":"${workspaceId}"})`,
		);
		// One project's Work, 100 at a time, without the descriptions the
		// panel never shows.
		const work = await call("/api/rpc/workItems/list", {
			method: "POST",
			body: JSON.stringify({
				json: { projectId, limit: 100, includeRelationships: true },
			}),
		});
		expect(work.status).toBe(200);
		expect(await work.json()).toMatchObject({
			json: { data: [{ id: WORK_ITEMS[0]!.id }] },
		});
		const read = calls.pop();
		expect(read).toContain('"limit":100');
		expect(read).toContain("description: null");
		// A Workspace in another organization stays closed.
		organizationId = "other-org";
		expect((await call(timeline, html)).status).toBe(404);
		// Other panes, views and writes never reach the gateway.
		const before = gateway.mock.calls.length;
		for (const [path, init] of [
			[`/workspace/${workspaceId}`, html],
			[`/workspace/${workspaceId}?pane=chat`, html],
			[`/workspace/${workspaceId}?pane=work&workView=edit`, html],
			[`/workspace/${workspaceId}?pane=work&workpiece=gadget:x`, html],
			[`/workspace/${workspaceId}?pane=work&pane=work`, html],
			["/workspace/not-a-workspace?pane=work", html],
			["/api/rpc/osWorkspaces/work/attachProject", { method: "POST" }],
			["/api/rpc/workItems/updateSpecification", { method: "POST" }],
			["/api/rpc/osCollaborators/access", { method: "POST" }],
		] as const)
			expect((await call(path, init)).status, path).toBeGreaterThanOrEqual(403);
		expect(gateway.mock.calls.length).toBe(before);
		expect(humanApi).not.toHaveBeenCalled();
	});
});
