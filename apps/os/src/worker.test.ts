// @vitest-environment node
import {
	repositoryCandidateDocKey,
	repositoryCandidateRoomName,
} from "@tedix/api-contract/utils/repository-candidate";
import { OIDC_SESSION_COOKIE } from "@tedix/auth/oidc-cookies";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import * as jwt from "@tedix/auth/jwt";
import type { SessionBrokerRpc } from "@tedix/auth/session-broker";
import { LOCAL_DEMO_PROJECT_ID } from "@tedix/auth/local-demo";
import {
	CLI_BROKER_SESSION_COOKIE,
	OS_BROKER_SESSION_COOKIE,
} from "./auth/session-broker";
import { handleOsRequest, type OsRouterEnv } from "./worker";
import type { TenantResolver } from "./os-worker-tenant-resolution";
import { authenticateWidgetBridge } from "./os-worker-mcp-bridge";

function assetsReturning(body: string, status = 200): OsRouterEnv {
	return {
		ASSETS: {
			fetch: async () =>
				new Response(body, {
					status,
					headers: { "Content-Type": "text/html; charset=utf-8" },
				}),
		},
	};
}

function envRecordingRequests(): OsRouterEnv & { seen: Request[] } {
	const seen: Request[] = [];
	return {
		seen,
		ASSETS: {
			fetch: async (request: Request) => {
				seen.push(request);
				return new Response("shell", { status: 200 });
			},
		},
	};
}

const API_SERVICE: NonNullable<OsRouterEnv["API_SERVICE"]> = {
	fetch: async () => new Response("unused", { status: 500 }),
};

const createIntent = vi.fn(async () => {
	return {
		authorizeUrl:
			"https://auth.tedix.dev/tedix/session/authorize?intent=intent_123456789012345678901234",
		expiresAt: Math.floor(Date.now() / 1000) + 60,
		intentId: "intent_123456789012345678901234",
	};
});

const SESSION_BROKER: SessionBrokerRpc = {
	createIntent,
	async exchangeCode() {
		return { kind: "logout" };
	},
};

const HOST_SESSION = "header.eyJkY3QiOiJULWhvc3Qtb3JnIn0.signature";

function withApiService<E extends OsRouterEnv>(
	env: E,
): E & { API_SERVICE: typeof API_SERVICE } {
	return { ...env, API_SERVICE };
}

const provisioned: TenantResolver = async () => ({
	provisioned: true,
	descopeTenantId: "T-host-org",
});
const unprovisioned: TenantResolver = async () => ({ provisioned: false });
const failing: TenantResolver = async () => {
	throw new Error("resolver down");
};

const CLAIMS = {
	sub: "user-1",
	dct: "T-host-org",
	iat: 1,
	exp: 2,
	iss: "project",
	aud: ["project"],
};

function mockSession(sub: string, dct: string) {
	const spy = vi
		.spyOn(jwt, "validateToken")
		.mockResolvedValue({ ...CLAIMS, sub, dct });
	onTestFinished(() => spy.mockRestore());
}

function recordingApi(
	respond: (request: Request) => Response = () => Response.json({}),
): OsRouterEnv & { seen: Request[] } {
	const seen: Request[] = [];
	return {
		seen,
		ASSETS: { fetch: async () => new Response("shell") },
		API_SERVICE: {
			fetch: async (request: Request) => {
				seen.push(request);
				return respond(request);
			},
		},
	};
}

describe("installation-owned OS host", () => {
	it("serves only the exact configured launcher and keeps managed hosts out", async () => {
		const env = {
			...assetsReturning("own shell"),
			OS_URL: "https://os.acme.example",
		};
		const own = await handleOsRequest(
			new Request("https://os.acme.example/"),
			env,
		);
		expect(own.status).toBe(200);
		expect(await own.text()).toBe("own shell");
		for (const host of [
			"tenant.os.acme.example",
			"os.acme.example.evil.test",
			"os.tedix.dev",
		]) {
			const response = await handleOsRequest(
				new Request(`https://${host}/`),
				env,
			);
			expect(response.status).toBe(404);
		}
	});
});

describe("route-scoped portable relay host gate", () => {
	it("refuses an unauthenticated browser before route verification or MCP", async () => {
		const response = await handleOsRequest(
			new Request("https://tedix.os.tedix.dev/_tedix/webmcp/portable-call", {
				method: "POST",
				headers: {
					Origin: "https://tedix.os.tedix.dev",
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					token: "forged",
					routeId: "workspaces",
					callable: "os.list_os_workspaces",
					args: {},
				}),
			}),
			{
				...assetsReturning("unused"),
				API_SERVICE,
				MCP_SERVICE: { fetch: async () => Response.json({}) },
			},
			provisioned,
		);
		expect(response.status).toBe(401);
	});
});

describe("Descope outbound SDK bridge", () => {
	const connect = (tenantId: string, env: OsRouterEnv) =>
		handleOsRequest(
			new Request(
				"https://acme.os.tedix.dev/auth/descope/v1/outbound/oauth/connect",
				{
					method: "POST",
					headers: {
						Cookie: `${OS_BROKER_SESSION_COOKIE}=${HOST_SESSION}`,
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						appId: "acme-api",
						tenantId,
						tenantLevel: true,
						options: {
							redirectUrl: "https://acme.os.tedix.dev/oauth/callback",
						},
					}),
				},
			),
			{ ...env, DESCOPE_PROJECT_ID: "project" },
			provisioned,
		);

	it("rejects a tenant target that differs from the workspace hostname", async () => {
		const response = await connect(
			"T-other-org",
			withApiService(assetsReturning("unused")),
		);
		expect(response.status).toBe(403);
	});

	it("allows a native tenant connection only with integrations management authority", async () => {
		createIntent.mockClear();
		const response = await connect("T-host-org", {
			...recordingApi(() =>
				Response.json({
					json: { authority: { permissions: ["integrations:manage"] } },
				}),
			),
			OS_SESSION_BROKER: SESSION_BROKER,
		});
		expect(response.status).toBe(200);
		expect(createIntent).toHaveBeenCalledWith(
			expect.objectContaining({
				operation: "outbound_connect",
				outboundAppId: "acme-api",
				tenantId: "T-host-org",
			}),
		);
	});
});

describe("widget bridge identity", () => {
	function widgetBridgeEnv(scopes: () => string[], policyAvailable = true) {
		mockSession("user-1", "T-host-org");
		const apiFetch = vi.fn(async (_request: Request) =>
			policyAvailable
				? Response.json({ json: { policyVersion: 1, scopes: scopes() } })
				: new Response("policy unavailable", { status: 503 }),
		);
		const mcpFetch = vi.fn(async (request: Request) => {
			const body = (await request.json()) as { id: number; method: string };
			if (!request.headers.get("X-Tedix-Browser-Scopes")) {
				return Response.json({ error: "insufficient_scope" }, { status: 403 });
			}
			return Response.json({
				jsonrpc: "2.0",
				id: body.id,
				result:
					body.method === "server/discover"
						? { supportedVersions: ["2026-07-28"] }
						: { content: [{ type: "text", text: "saved report" }] },
			});
		});
		return {
			...assetsReturning("unused"),
			DESCOPE_PROJECT_ID: "project",
			API_SERVICE: { fetch: apiFetch },
			MCP_SERVICE: { fetch: mcpFetch },
			apiFetch,
			mcpFetch,
		};
	}

	function widgetRequest(kind: "resource" | "mcp") {
		return new Request(
			kind === "resource"
				? "https://tedix.os.tedix.dev/widgets/resource?app=example&uri=ui://widgets/review.html"
				: "https://tedix.os.tedix.dev/widgets/mcp",
			{
				method: kind === "resource" ? "GET" : "POST",
				headers: {
					Cookie: `${OS_BROKER_SESSION_COOKIE}=${HOST_SESSION}`,
					Origin: "https://tedix.os.tedix.dev",
				},
				...(kind === "mcp"
					? {
							body: JSON.stringify({
								app: "example",
								method: "tools/call",
								params: { name: "get_report", arguments: {} },
							}),
						}
					: {}),
			},
		);
	}

	it.each(["resource", "mcp"] as const)(
		"refuses the widget %s relay when policy resolution fails",
		async (kind) => {
			const env = widgetBridgeEnv(() => ["mcp:apps.read"], false);
			const response = await handleOsRequest(
				widgetRequest(kind),
				env,
				provisioned,
			);
			expect(response.status).toBe(403);
			expect(env.mcpFetch).not.toHaveBeenCalled();
		},
	);

	it("re-evaluates revoked browser permissions on the next widget call", async () => {
		let scopes = ["mcp:apps.read"];
		const env = widgetBridgeEnv(() => scopes);
		expect(
			(await handleOsRequest(widgetRequest("mcp"), env, provisioned)).status,
		).toBe(200);
		scopes = [];
		expect(
			(await handleOsRequest(widgetRequest("mcp"), env, provisioned)).status,
		).toBe(403);
		expect(env.apiFetch).toHaveBeenCalledTimes(2);
	});

	it("projects the broker session's user only when it was issued for the host org", async () => {
		const authenticate = (dct: string) =>
			authenticateWidgetBridge(
				new Request("https://tedix.os.tedix.dev/widgets/resource", {
					headers: { Cookie: `${OS_BROKER_SESSION_COOKIE}=session-jwt` },
				}),
				{ ...assetsReturning("unused"), DESCOPE_PROJECT_ID: "project" },
				"T-host-org",
				async () => ({ ...CLAIMS, dct }),
			);
		const result = await authenticate("T-host-org");
		expect(result?.serviceIdentity).toEqual({
			sessionToken: "session-jwt",
			tenantId: "T-host-org",
		});
		expect(result?.request.headers.get("Cookie")).toContain("DS=session-jwt");
		expect(await authenticate("T-other")).toBeNull();
	});
});

describe("/capn server-side gate", () => {
	it("requires an authenticated session on a provisioned tenant host", async () => {
		// 401 (not 404) proves the route is served and auth is what stopped it.
		const response = await handleOsRequest(
			new Request("https://tedix.os.tedix.dev/capn", {
				headers: { Upgrade: "websocket", Origin: "https://tedix.os.tedix.dev" },
			}),
			withApiService(envRecordingRequests()),
			provisioned,
		);
		expect(response.status).toBe(401);
	});
});

describe("Tedix OS origin router", () => {
	it("serves a permanent share address signed-out and forwards only this host's own session to the open call", async () => {
		const env = {
			...recordingApi(() => Response.json({ ok: true })),
			OS_SESSION_BROKER: SESSION_BROKER,
		};
		const { seen } = env;
		const navigation = {
			Accept: "text/html",
			"Sec-Fetch-Dest": "document",
			"Sec-Fetch-Mode": "navigate",
			"Sec-Fetch-Site": "cross-site",
		};
		const navigate = (path: string) =>
			handleOsRequest(
				new Request(`https://acme.os.tedix.dev${path}`, {
					headers: navigation,
				}),
				env,
				provisioned,
			);
		for (const path of [
			"/s/AbCdEfGhIjKlMnOpQrStUv",
			"/s/AbCdEfGhIjKlMnOpQrStUv/launch-brief",
		]) {
			const document = await navigate(path);
			expect(document.status, path).toBe(200);
			expect(await document.text()).toContain("shell");
			expect(document.headers.get("X-Robots-Tag")).toContain("noindex");
			expect(document.headers.get("Cache-Control")).toBe("private, no-store");
			// The link preview is asked for as this host's tenant, with no
			// visitor credential.
			const preview = seen.at(-1)!;
			expect(new URL(preview.url).pathname).toBe("/os-shared/preview");
			expect(preview.headers.get("X-Tedix-Tenant-Id")).toBe("T-host-org");
			expect(preview.headers.get("Cookie")).toBeNull();
			expect(await preview.json()).toEqual({ id: "AbCdEfGhIjKlMnOpQrStUv" });
		}
		// Crawlers fetch the preview picture without an account.
		const picture = await handleOsRequest(
			new Request("https://acme.os.tedix.dev/images/share-preview.png", {
				headers: { Accept: "text/html,image/*" },
			}),
			env,
			provisioned,
		);
		expect(picture.status).toBe(200);
		// A malformed id is an ordinary signed-out document.
		expect((await navigate("/s/not-an-id")).status).toBe(302);
		// ?sign-in goes through the ordinary gate and returns to the same address.
		const signIn = await navigate("/s/AbCdEfGhIjKlMnOpQrStUv?sign-in");
		expect(signIn.status).toBe(302);
		const bounce = new URL(signIn.headers.get("Location")!);
		expect(bounce.pathname).toBe("/auth/session-broker/continue");
		expect(bounce.searchParams.get("redirect_to")).toBe(
			"/s/AbCdEfGhIjKlMnOpQrStUv?sign-in",
		);

		const open = (
			headers: Record<string, string>,
			path = "/api/os-shared/open",
			resolver: TenantResolver = provisioned,
		) =>
			handleOsRequest(
				new Request(`https://acme.os.tedix.dev${path}`, {
					method: "POST",
					headers: { "Content-Type": "application/json", ...headers },
					body: JSON.stringify({ id: "AbCdEfGhIjKlMnOpQrStUv" }),
				}),
				env,
				resolver,
			);
		// Signed out: no credential at all, but the host tenant is asserted.
		expect((await open({})).status).toBe(200);
		expect(new URL(seen.at(-1)!.url).pathname).toBe("/os-shared/open");
		expect(seen.at(-1)!.headers.get("Cookie")).toBeNull();
		expect(seen.at(-1)!.headers.get("X-Tedix-Tenant-Id")).toBe("T-host-org");
		// This host's own session rides along; a client-chosen bearer never does.
		await open({
			Authorization: "Bearer attacker-selected",
			Cookie: `${OS_BROKER_SESSION_COOKIE}=${HOST_SESSION}`,
		});
		expect(seen.at(-1)!.headers.get("Cookie")).toContain(`DS=${HOST_SESSION}`);
		expect(seen.at(-1)!.headers.get("Authorization")).toBeNull();
		// A session minted for another tenant is dropped, not forwarded.
		expect(
			(
				await open({
					Cookie: `${OS_BROKER_SESSION_COOKIE}=header.eyJkY3QiOiJULW90aGVyIn0.sig`,
				})
			).status,
		).toBe(200);
		expect(seen.at(-1)!.headers.get("Cookie")).toBeNull();
		// The app calls never carry a browser credential.
		await open(
			{ Cookie: `${OS_BROKER_SESSION_COOKIE}=${HOST_SESSION}` },
			"/api/os-shared/app/open",
		);
		expect(seen.at(-1)!.headers.get("Cookie")).toBeNull();
		// An OIDC organization's own session is forwarded alone, under its name.
		const oidcOpen = await open(
			{
				Cookie: `${OIDC_SESSION_COOKIE}=oidc-session; ${OS_BROKER_SESSION_COOKIE}=${HOST_SESSION}; other=1`,
			},
			"/api/os-shared/open",
			async () => ({
				provisioned: true,
				identityProvider: "oidc",
				organizationId: "org-acme",
			}),
		);
		expect(oidcOpen.status).toBe(200);
		expect(seen.at(-1)!.headers.get("Cookie")).toBe(
			`${OIDC_SESSION_COOKIE}=oidc-session`,
		);
		expect(seen.at(-1)!.headers.get("X-Tedix-Tenant-Id")).toBe("org-acme");
	});

	it("rejects a cross-site broker start before creating an intent", async () => {
		const response = await handleOsRequest(
			new Request("https://acme.os.tedix.dev/auth/session-broker/start", {
				headers: { "Sec-Fetch-Site": "cross-site" },
			}),
			{
				...withApiService(assetsReturning("shell")),
				OS_SESSION_BROKER: SESSION_BROKER,
			},
			provisioned,
		);
		expect(response.status).toBe(403);
	});

	it("uses a distinct HttpOnly launcher session for the browser-to-API boundary", async () => {
		const env = recordingApi(() => Response.json({ organizations: [] }));
		const response = await handleOsRequest(
			new Request("https://os.tedix.dev/api/rpc/userProfile/getMine", {
				method: "POST",
				headers: {
					Authorization: "Bearer attacker-selected",
					Cookie: `${OS_BROKER_SESSION_COOKIE}=broker-jwt; keep=value`,
				},
				body: "{}",
			}),
			env,
			provisioned,
		);
		expect(response.status).toBe(200);
		expect(env.seen).toHaveLength(1);
		expect(env.seen[0]?.headers.get("Authorization")).toBeNull();
		expect(env.seen[0]?.headers.get("Cookie")).toBe(
			"keep=value; DS=broker-jwt",
		);
		expect(env.seen[0]?.headers.get("X-Tedix-Tenant-Id")).toBeNull();
	});

	it("forwards signed-in POST bodies intact, including a dictation upload's kernel token", async () => {
		const env = {
			...recordingApi(),
			ASSETS: {
				// The real asset binding reconstructs the request it is given.
				fetch: async (request: Request) => {
					new Request(request);
					return new Response("shell");
				},
			},
			MCP_SERVICE: { fetch: async () => new Response("unused") },
			DESCOPE_PROJECT_ID: "P-test",
		};
		const post = (path: string, headers: Record<string, string> = {}) =>
			handleOsRequest(
				new Request(`https://acme.os.tedix.dev${path}`, {
					method: "POST",
					headers: {
						Cookie: `${OS_BROKER_SESSION_COOKIE}=${HOST_SESSION}`,
						...headers,
					},
					body: "request-body",
				}),
				env,
				provisioned,
			);
		const dictation = await post("/api/kernel/voice/transcribe", {
			Authorization: "Bearer kernel-token",
		});
		expect(dictation.status).toBe(200);
		expect(env.seen[0]?.headers.get("Authorization")).toBe(
			"Bearer kernel-token",
		);
		expect(env.seen[0]?.headers.get("Cookie")).toBe(`DS=${HOST_SESSION}`);
		expect(await env.seen[0]?.text()).toBe("request-body");
		expect((await post("/api/rpc/userProfile/getMine")).status).toBe(200);
		expect(await env.seen[1]?.text()).toBe("request-body");
		// A POST outside /api falls through the MCP bridge to the asset
		// fallback; the bridge must not take its body on the way.
		expect((await post("/rpc/workInteractions/listAudit")).status).toBe(200);
	});

	it("allows only named launcher bootstrap verbs to use an initial Descope session", async () => {
		const env = recordingApi(() => Response.json({ json: { created: true } }));
		const call = (path: string, headers: Record<string, string>) =>
			handleOsRequest(
				new Request(`https://os.tedix.dev${path}`, {
					method: "POST",
					headers,
					body: "{}",
				}),
				env,
				provisioned,
			);
		const cookieBootstrap = await call(
			"/api/rpc/organizations/getMyOrganization",
			{
				Authorization: "Bearer attacker-selected",
				Cookie: "DS=initial-descope-jwt; keep=value",
			},
		);
		expect(cookieBootstrap.status).toBe(200);
		expect(env.seen[0]?.headers.get("Authorization")).toBe(
			"Bearer attacker-selected",
		);
		expect(env.seen[0]?.headers.get("Cookie")).toBeNull();
		expect(
			(
				await call("/api/rpc/organizations/listOsMine", {
					Cookie: "DS=initial-descope-jwt",
				})
			).status,
		).toBe(401);

		const bearer = { Authorization: "Bearer just-issued-descope-jwt" };
		for (const path of [
			"/api/rpc/organizations/getMyOrganization",
			"/cli/api/rpc/organizations/getMyOrganization",
			"/api/rpc/members/acceptInvitation",
			// `tedix login` consent from a browser with no Tedix OS session.
			"/api/rpc/directory/listMyWorkspaces",
			"/api/rpc/organizations/stageMultiOrgMcpConsent",
			"/api/rpc/organizations/getMcpConsentOptions",
		]) {
			expect((await call(path, bearer)).status, path).toBe(200);
			expect(env.seen.at(-1)?.headers.get("Authorization")).toBe(
				bearer.Authorization,
			);
		}
		expect(env.seen).toHaveLength(7);
		for (const path of [
			"/api/rpc/organizations/revokeMultiOrgMcpConsent",
			"/api/rpc/organizations/listOsMine",
			"/cli/api/rpc/organizations/listOsMine",
			"/cli/api/rpc/directory/listMyWorkspaces",
			"/cli/api/rpc/organizations/stageMultiOrgMcpConsent",
			"/cli/api/rpc/organizations/getMcpConsentOptions",
		]) {
			expect((await call(path, bearer)).status, path).toBe(401);
		}
		expect(env.seen).toHaveLength(7);
	});

	it("keeps the CLI picker session isolated from OS launcher and tenant APIs", async () => {
		const env = recordingApi(() => Response.json({ organizations: [] }));
		const call = (url: string, cookie: string) =>
			handleOsRequest(
				new Request(url, {
					method: "POST",
					headers: { Cookie: cookie },
					body: "{}",
				}),
				env,
				provisioned,
			);
		const listMine = "https://os.tedix.dev/cli/api/rpc/organizations/listMine";
		expect(
			(await call(listMine, `${OS_BROKER_SESSION_COOKIE}=os-jwt`)).status,
		).toBe(401);
		expect(
			(
				await call(
					"https://acme.os.tedix.dev/api/rpc/osWorkspaces/list",
					`${CLI_BROKER_SESSION_COOKIE}=cli-jwt`,
				)
			).status,
		).toBe(401);
		expect(
			(await call(listMine, `${CLI_BROKER_SESSION_COOKIE}=cli-jwt`)).status,
		).toBe(200);
		expect(env.seen).toHaveLength(1);
		expect(env.seen[0]?.headers.get("Cookie")).toBe("DS=cli-jwt");
	});

	it("leaves tenant HTML free of session-cookie mutations", async () => {
		const response = await handleOsRequest(
			new Request("https://acme.os.tedix.dev/", {
				headers: {
					Accept: "text/html",
					Cookie: `${OS_BROKER_SESSION_COOKIE}=${HOST_SESSION}`,
				},
			}),
			withApiService(assetsReturning("shell")),
			provisioned,
		);
		expect(response.headers.getSetCookie()).toHaveLength(0);
		const apex = await handleOsRequest(
			new Request("https://os.tedix.dev/"),
			assetsReturning("shell"),
			provisioned,
		);
		expect(apex.headers.getSetCookie()).toHaveLength(0);
	});

	it("serves a tenant document only when its product cookie matches", async () => {
		const response = await handleOsRequest(
			new Request("https://acme.os.tedix.dev/", {
				headers: {
					Accept: "text/html",
					Cookie: `DS=header.eyJkY3QiOiJULW90aGVyIn0.signature; ${OS_BROKER_SESSION_COOKIE}=${HOST_SESSION}`,
				},
			}),
			withApiService(assetsReturning("shell")),
			provisioned,
		);
		expect(response.status).toBe(200);
		await expect(response.text()).resolves.toBe("shell");
	});

	it("refuses unprovisioned or unresolvable hosts before assets or the API proxy", async () => {
		for (const [host, resolver, status] of [
			["squatter", unprovisioned, 404],
			["anyone", failing, 503],
		] as const) {
			for (const path of ["/", "/api/rpc/anything"]) {
				const env = withApiService(envRecordingRequests());
				const response = await handleOsRequest(
					new Request(`https://${host}.os.tedix.dev${path}`, {
						headers: { Cookie: `${OS_BROKER_SESSION_COOKIE}=${HOST_SESSION}` },
					}),
					env,
					resolver,
				);
				expect(response.status, `${host}${path}`).toBe(status);
				expect(env.seen).toHaveLength(0);
			}
		}
	});

	it("proxies /api/* with only the product session, the host tenant and no forged trust markers", async () => {
		// None of these may reach the trusted apps/api binding, or a future
		// Host/CF-Connecting-IP refactor turns them into a cross-tenant grant.
		const forged = {
			"X-Service-Binding": "true",
			"X-Tedix-Caller-Type": "mcp-edge-external-agent",
			"X-Tedix-Tedi-Id": "tedi-victim",
			"X-Tedix-Tedi-Scopes": "platform:admin",
			"X-Tedix-Acting-User": "U-attacker",
			"X-Tedix-Admin-Token": "forged",
			"X-Tedix-External-Agent-Principal-Id": "P-forged",
			"x-tedix-auth-type": "service",
		};
		const env = recordingApi(() => Response.json({ conversations: [] }));
		const response = await handleOsRequest(
			new Request(
				"https://acme.os.tedix.dev/api/rpc/kernelRuntime/listConversations?x=1",
				{
					method: "POST",
					headers: {
						...forged,
						Authorization: "Bearer attacker-selected",
						Cookie: `DS=stale; keep=value; ${OS_BROKER_SESSION_COOKIE}=${HOST_SESSION}`,
						"X-Tedix-Tenant-Id": "T-evil",
					},
					body: '{"json":{}}',
				},
			),
			env,
			provisioned,
		);
		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({ conversations: [] });
		expect(env.seen).toHaveLength(1);
		const proxied = env.seen[0]!;
		expect(proxied.url).toBe(
			"https://api/rpc/kernelRuntime/listConversations?x=1",
		);
		expect(proxied.method).toBe("POST");
		expect(proxied.headers.get("Authorization")).toBeNull();
		expect(proxied.headers.get("Cookie")).toBe(
			`keep=value; DS=${HOST_SESSION}`,
		);
		expect(proxied.headers.get("X-Tedix-Tenant-Id")).toBe("T-host-org");
		for (const name of Object.keys(forged)) {
			expect(proxied.headers.get(name), name).toBeNull();
		}
	});

	it("proxies signed workspace-file part PUTs without a session, body intact", async () => {
		const env = recordingApi(() => Response.json({ partNumber: 1, etag: "a" }));
		const url = "/workspace-file-uploads/org-1/ws-1/res-1/1?exp=123&sig=abc";
		const response = await handleOsRequest(
			new Request(`https://acme.os.tedix.dev/api${url}`, {
				method: "PUT",
				headers: {
					// Ambient credentials must not reach apps/api.
					Cookie: "keep=value",
					Authorization: "Bearer ambient",
					"Content-Type": "application/octet-stream",
				},
				body: "part-bytes",
			}),
			env,
			provisioned,
		);
		expect(response.status).toBe(200);
		expect(env.seen).toHaveLength(1);
		const proxied = env.seen[0]!;
		expect(proxied.url).toBe(`https://api${url}`);
		expect(proxied.method).toBe("PUT");
		expect(await proxied.text()).toBe("part-bytes");
		expect(proxied.headers.get("Cookie")).toBeNull();
		expect(proxied.headers.get("Authorization")).toBeNull();
		expect(proxied.headers.get("X-Tedix-Tenant-Id")).toBe("T-host-org");
	});

	it("drains a workspace-file part before apps/api refuses it unread", async () => {
		// apps/api can answer 404 before reading the part; a forwarded live
		// stream would then be read after the response was sent.
		let drained = false;
		const env = recordingApi(() => new Response("gone", { status: 404 }));
		const response = await handleOsRequest(
			new Request(
				"https://acme.os.tedix.dev/api/workspace-file-uploads/org-1/ws-1/res-1/1?exp=1&sig=s",
				{
					method: "PUT",
					body: new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(new TextEncoder().encode("part-bytes"));
						},
						pull(controller) {
							drained = true;
							controller.close();
						},
					}),
					duplex: "half",
				} as RequestInit,
			),
			env,
			provisioned,
		);
		expect(response.status).toBe(404);
		expect(drained).toBe(true);
		expect(await env.seen[0]!.text()).toBe("part-bytes");

		const oversized = recordingApi();
		const tooLarge = await handleOsRequest(
			new Request(
				"https://acme.os.tedix.dev/api/workspace-file-uploads/org-1/ws-1/res-1/1?exp=1&sig=s",
				{ method: "PUT", body: new Uint8Array(8 * 1024 * 1024 + 1) },
			),
			oversized,
			provisioned,
		);
		expect(tooLarge.status).toBe(413);
		expect(oversized.seen).toHaveLength(0);
	});

	it("refuses a mismatched product session before the API binding", async () => {
		const env = recordingApi();
		const response = await handleOsRequest(
			new Request("https://acme.os.tedix.dev/api/rpc/anything", {
				method: "POST",
				headers: {
					Cookie: `${OS_BROKER_SESSION_COOKIE}=header.eyJkY3QiOiJULW90aGVyIn0.signature`,
				},
				body: "{}",
			}),
			env,
			provisioned,
		);
		expect(response.status).toBe(401);
		expect(env.seen).toHaveLength(0);
	});

	it("refuses a hostname outside the managed OS suffix", async () => {
		const env = envRecordingRequests();
		const response = await handleOsRequest(
			new Request("https://evil.example.com/"),
			env,
		);
		expect(response.status).toBe(404);
		// The shell must not be reachable at all — not merely unauthenticated.
		expect(env.seen).toHaveLength(0);
	});

	it("frames nothing and privately caches only successful hashed static code", async () => {
		const immutable = "private, max-age=31536000, immutable";
		const noStore = "private, no-store";
		for (const [path, mime, status, cookie, cache] of [
			[
				"/assets/os-AbCd1234.js",
				"text/javascript; charset=utf-8",
				200,
				false,
				immutable,
			],
			["/assets/work-AbCd1234.css", "text/css", 200, false, immutable],
			["/assets/missing-AbCd1234.js", "text/html", 200, false, noStore],
			["/assets/os.js", "text/javascript", 200, false, noStore],
			["/assets/os-AbCd1234.js", "text/javascript", 404, false, noStore],
			["/assets/os-AbCd1234.js", "text/javascript", 200, true, noStore],
			[
				"/assets/os-AbCd1234.js?private=1",
				"text/javascript",
				200,
				false,
				noStore,
			],
			["/work", "text/html", 200, false, noStore],
		] as const) {
			const response = await handleOsRequest(
				new Request(`https://tedix.os.tedix.dev${path}`),
				{
					ASSETS: {
						fetch: async () =>
							new Response("body", {
								status,
								headers: {
									"Content-Type": mime,
									...(cookie ? { "Set-Cookie": "session=value" } : {}),
								},
							}),
					},
				},
			);
			expect(response.headers.get("Cache-Control"), path).toBe(cache);
			expect(response.headers.get("X-Frame-Options")).toBe("DENY");
			expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
		}
	});

	it("answers a missing hashed build asset with 404, never the shell or a 500", async () => {
		for (const fetchAsset of [
			async () =>
				new Response("shell", {
					status: 200,
					headers: { "Content-Type": "text/html" },
				}),
			async () => new Response("missing", { status: 404 }),
			async () => {
				throw new Error("asset lookup failed");
			},
		]) {
			const response = await handleOsRequest(
				new Request(
					"https://tedix.os.tedix.dev/assets/approval-decision-tBHhSxDN.js",
				),
				{ ASSETS: { fetch: fetchAsset } },
			);
			expect(response.status).toBe(404);
			expect(response.headers.get("Cache-Control")).toBe("private, no-store");
			expect(response.headers.get("Content-Type")).not.toContain("html");
		}
	});

	it("serves only the static sandbox proxy to signed-out iframe navigations", async () => {
		const iframe = (path: string, body: string) =>
			handleOsRequest(
				new Request(`https://acme.os.tedix.dev${path}`, {
					headers: { Accept: "text/html", "Sec-Fetch-Dest": "iframe" },
				}),
				withApiService(assetsReturning(body)),
				provisioned,
			);
		for (const path of ["/sandbox_proxy", "/sandbox_proxy.html?csp=%7B%7D"]) {
			const response = await iframe(path, "sandbox proxy");
			expect(response.status).toBe(200);
			expect(await response.text()).toBe("sandbox proxy");
			expect(response.headers.get("Location")).toBeNull();
			expect(response.headers.get("X-Frame-Options")).toBe("SAMEORIGIN");
			expect(response.headers.get("Content-Security-Policy")).toBe(
				"frame-ancestors 'self'",
			);
		}
		for (const path of [
			"/canvas",
			"/sandbox_proxy/other",
			"/sandbox_proxy.html/other",
		]) {
			const ordinary = await iframe(path, "shell");
			expect(ordinary.status).toBe(302);
			expect(ordinary.headers.get("X-Frame-Options")).toBe("DENY");
		}
	});
});

describe("collaboration socket routing", () => {
	const upgradeHeaders = { Upgrade: "websocket" };
	const outputId = "11111111-1111-4111-8111-111111111111";
	const outputDocKey = `output:${outputId}`;

	function collabEnv(
		respond: (request: Request) => Response = () => Response.json({ json: {} }),
	): OsRouterEnv & {
		apiRequests: Request[];
		roomRequests: Request[];
		roomNames: string[];
	} {
		const apiRequests: Request[] = [];
		const roomRequests: Request[] = [];
		const roomNames: string[] = [];
		return {
			apiRequests,
			roomRequests,
			roomNames,
			ASSETS: { fetch: async () => new Response("shell") },
			API_SERVICE: {
				fetch: async (request: Request) => {
					apiRequests.push(request);
					return respond(request);
				},
			},
			COLLAB_ROOM: {
				idFromName: (name: string) => {
					roomNames.push(name);
					return name;
				},
				get: () => ({
					fetch: async (request: Request) => {
						roomRequests.push(request);
						// workerd would return 101; undici refuses <200, so a stand-in body marks the room hit.
						return new Response("room-upgrade", { status: 200 });
					},
				}),
			},
		};
	}

	it("does not enable the local demo credential on a non-loopback origin", async () => {
		const env = {
			...collabEnv(),
			DESCOPE_PROJECT_ID: LOCAL_DEMO_PROJECT_ID,
			TEDIX_LOCAL_DEMO_ENABLED: "true",
		};
		const response = await handleOsRequest(
			new Request(
				`https://example.com/collab/ws-1/${encodeURIComponent(outputDocKey)}`,
				{
					headers: upgradeHeaders,
				},
			),
			env,
			unprovisioned,
		);

		expect(response.status).toBe(404);
		expect(env.apiRequests).toHaveLength(1);
		expect(new URL(env.apiRequests[0]!.url).pathname).toBe(
			"/rpc/osTenant/resolveHostname",
		);
		expect(env.apiRequests[0]!.headers.has("Authorization")).toBe(false);
		expect(env.roomRequests).toHaveLength(0);
	});

	it("admits a runtime app room through the app's own read", async () => {
		const gadgetId = "44444444-4444-4444-8444-444444444444";
		const env = collabEnv(() =>
			Response.json({
				json: { gadget: { id: gadgetId, workspaceId: "ws-1" } },
			}),
		);
		const response = await handleOsRequest(
			new Request(
				`https://tedix.os.tedix.dev/collab/ws-1/${encodeURIComponent(`app:${gadgetId}`)}`,
				{ headers: { ...upgradeHeaders, "X-API-Key": "sk_external" } },
			),
			env,
			provisioned,
		);
		await expect(response.text()).resolves.toBe("room-upgrade");
		expect(new URL(env.apiRequests[0]!.url).pathname).toMatch(
			/osWorkspaces\/gadgets\/get$/,
		);
		expect(env.roomNames).toEqual([`tedix:ws-1:app:${gadgetId}`]);
	});

	it.each([
		"allowed",
		"denied",
		"foreign",
		"wrong-room",
		"sealed",
		"unverified",
	])(
		"authorizes exact Work repository scope before the %s socket upgrade",
		async (access) => {
			mockSession("owner", "T-host-org");
			const scope = {
				organizationId: "org-database-example",
				workItemId: "11111111-1111-4111-8111-111111111111",
				attemptId: "22222222-2222-4222-8222-222222222222",
				admissionId: "33333333-3333-4333-8333-333333333333",
				baseRevision: "a".repeat(40),
				selectionDigest: "b".repeat(64),
			};
			const descriptor = {
				version: 1,
				...scope,
				repositoryId: "example",
				repositoryName: "work-example",
				files: [{ path: "client.js", blobRevision: "c".repeat(40), bytes: 6 }],
				roomName: repositoryCandidateRoomName(scope),
				docKey: repositoryCandidateDocKey(scope),
				createdAt: "2026-11-03T00:00:00.000Z",
			};
			const base = collabEnv((request) => {
				const path = new URL(request.url).pathname;
				if (path.endsWith("/userSettings/getContext"))
					return Response.json({
						json: { organization: { id: "org-database-example" } },
					});
				if (path.endsWith("/members/listMembers"))
					return Response.json({
						json: { data: [{ descopeUserId: "owner", name: "Owner" }] },
					});
				if (access === "denied")
					return Response.json(
						{ json: { message: "Forbidden" } },
						{ status: 403 },
					);
				return Response.json({
					json: {
						descriptor: {
							...descriptor,
							...(access === "foreign"
								? { organizationId: "another-org" }
								: {}),
							...(access === "wrong-room" ? { roomName: "caller-room" } : {}),
						},
						state: { sealed: access === "sealed" },
					},
				});
			});
			const env = {
				...base,
				DESCOPE_PROJECT_ID: access === "unverified" ? undefined : "project",
			};
			const response = await handleOsRequest(
				new Request(
					`https://tedix.os.tedix.dev/collab/work/${scope.workItemId}/${encodeURIComponent(descriptor.docKey)}`,
					{
						headers: {
							...upgradeHeaders,
							Authorization: "Bearer fictional-session",
							"X-Tedix-Repository-Candidate-Access": "forged",
							"X-Tedix-Collab-Access": "forged",
						},
					},
				),
				env,
				provisioned,
			);
			expect(new URL(base.apiRequests[0]!.url).pathname).toMatch(
				/workItems\/readRepositoryCandidate$/,
			);
			if (access === "allowed") {
				await expect(response.text()).resolves.toBe("room-upgrade");
				expect(base.roomNames).toEqual([repositoryCandidateRoomName(scope)]);
				expect(
					base.roomRequests[0]!.headers.get("X-Tedix-Collab-Access"),
				).toBeNull();
				expect(base.roomRequests[0]!.headers.get("Authorization")).toBeNull();
				expect(
					JSON.parse(
						base.roomRequests[0]!.headers.get(
							"X-Tedix-Repository-Candidate-Access",
						)!,
					),
				).toEqual({ descriptor, userId: "owner" });
			} else {
				expect(response.status).toBe(403);
				expect(base.roomRequests).toHaveLength(0);
			}
		},
	);

	it.each(["build", "use", "stale", "foreign", "unverified"])(
		"checks proposal builder access and pinned base before opening a %s code room",
		async (access) => {
			mockSession("builder", "guest-org");
			const gadgetId = "44444444-4444-4444-8444-444444444444";
			const proposalId = "55555555-5555-4555-8555-555555555555";
			const baseRevisionId = "66666666-6666-4666-8666-666666666666";
			const base = collabEnv(() =>
				access === "foreign"
					? Response.json({ json: { message: "Forbidden" } }, { status: 403 })
					: Response.json({
							json: {
								role: access === "use" ? "use" : "build",
								revisionId: access === "stale" ? "other-base" : baseRevisionId,
							},
						}),
			);
			const env = {
				...base,
				DESCOPE_PROJECT_ID: access === "unverified" ? undefined : "project",
			};
			const key = `app-draft:${gadgetId}:${proposalId}:${baseRevisionId}`;
			const response = await handleOsRequest(
				new Request(
					`https://tedix.os.tedix.dev/collab/ws-1/${encodeURIComponent(key)}`,
					{
						headers: {
							...upgradeHeaders,
							Authorization: "Bearer builder-token",
						},
					},
				),
				env,
				provisioned,
			);
			expect(new URL(base.apiRequests[0]!.url).pathname).toMatch(
				/osAppRuntime\/draft$/,
			);
			if (access === "build") {
				await expect(response.text()).resolves.toBe("room-upgrade");
				expect(base.roomNames).toEqual([`tedix:ws-1:${key}`]);
				expect(
					JSON.parse(
						base.roomRequests[0]!.headers.get("X-Tedix-Collab-Access")!,
					),
				).toMatchObject({
					workspaceId: "ws-1",
					userId: "builder",
					role: "build",
					appDraft: { gadgetId, proposalId, baseRevisionId },
				});
			} else {
				expect(response.status).toBe(403);
				expect(base.roomRequests).toHaveLength(0);
			}
		},
	);

	it("admits a use guest to the workspace roster with only allowlisted identity fields", async () => {
		mockSession("guest-user", "guest-org");
		const base = collabEnv(() =>
			Response.json({
				json: { workspaceId: "ws-1", displayName: "Guest User", role: "use" },
			}),
		);
		const env = { ...base, DESCOPE_PROJECT_ID: "project" };
		const response = await handleOsRequest(
			new Request(
				`https://tedix.os.tedix.dev/collab/ws-1/${encodeURIComponent("workspace:ws-1")}`,
				{
					headers: {
						...upgradeHeaders,
						Authorization: "Bearer guest-session",
					},
				},
			),
			env,
			provisioned,
		);
		await expect(response.text()).resolves.toBe("room-upgrade");
		expect(new URL(base.apiRequests[0]!.url).pathname).toMatch(
			/osCollaborators\/presence$/,
		);
		expect(base.roomNames).toEqual(["tedix:ws-1:workspace:ws-1"]);
		expect(
			JSON.parse(base.roomRequests[0]!.headers.get("X-Tedix-Collab-Access")!),
		).toEqual({ workspaceId: "ws-1", userId: "guest-user", role: "use" });
		const projected = JSON.parse(
			base.roomRequests[0]!.headers.get("X-Tedix-Collab-Presence")!,
		);
		expect(projected).toMatchObject({
			displayName: "Guest User",
			kind: "human",
			role: "use",
			verified: true,
		});
		expect(JSON.stringify(projected)).not.toContain("guest-user");
		expect(base.roomRequests[0]!.headers.get("Authorization")).toBeNull();
	});

	it.each([
		["busy", 503, 503],
		["denied", 403, 403],
	])(
		"answers a %s workspace authorization read with %s",
		async (_case, apiStatus, expected) => {
			mockSession("guest-user", "guest-org");
			const base = collabEnv(() =>
				Response.json({ json: { message: "x" } }, { status: apiStatus }),
			);
			const response = await handleOsRequest(
				new Request(
					`https://tedix.os.tedix.dev/collab/ws-1/${encodeURIComponent("workspace:ws-1")}`,
					{ headers: { ...upgradeHeaders, Authorization: "Bearer s" } },
				),
				{ ...base, DESCOPE_PROJECT_ID: "project" },
				provisioned,
			);
			expect(response.status).toBe(expected);
			expect(base.roomRequests).toHaveLength(0);
		},
	);
});

describe("organization custom hostname routing", () => {
	it("resolves the host afresh and asserts its own tenant on every API request", async () => {
		let active = true;
		const apiFetch = vi.fn(async (request: Request) => {
			if (new URL(request.url).pathname.endsWith("/osTenant/resolveHostname"))
				return Response.json({
					json: {
						provisioned: active,
						slug: active ? "alpha" : null,
						organizationId: active ? "org-alpha" : null,
						descopeTenantId: active ? "T-host-org" : null,
					},
				});
			return Response.json({
				hostTenant: request.headers.get("X-Tedix-Tenant-Id"),
			});
		});
		const env = {
			...assetsReturning("shell"),
			API_SERVICE: { fetch: apiFetch },
		};
		const request = () =>
			new Request("https://share.example.com/api/os-shared/redeem", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Tedix-Tenant-Id": "other-org",
					Authorization: "Bearer other-org",
				},
				body: JSON.stringify({ token: "opaque" }),
			});
		const first = await handleOsRequest(request(), env);
		expect(first.status).toBe(200);
		expect(await first.json()).toEqual({ hostTenant: "T-host-org" });
		const proxied = apiFetch.mock.calls[1]![0];
		expect(proxied.headers.has("Authorization")).toBe(false);
		active = false;
		const refused = await handleOsRequest(request(), env);
		expect(refused.status).toBe(404);
		expect(await refused.text()).toContain(
			"No Tedix OS organization at this hostname.",
		);
		expect(
			apiFetch.mock.calls.filter(([req]) =>
				new URL(req.url).pathname.endsWith("/osTenant/resolveHostname"),
			),
		).toHaveLength(2);
	});
	it("fails closed when custom-host resolution is unavailable", async () => {
		const env = {
			...assetsReturning("shell"),
			API_SERVICE: {
				fetch: async () => new Response("unavailable", { status: 503 }),
			},
		};
		expect(
			(
				await handleOsRequest(
					new Request("https://share.example.com/guest"),
					env,
				)
			).status,
		).toBe(503);
	});
});

describe("custom-host share sign-in return", () => {
	it.each([false, true])(
		"returns to /s only while the organization binding is unchanged (transfer=%s)",
		async (transferred) => {
			let organizationId = "org-acme";
			const apiFetch = vi.fn(async () =>
				Response.json({
					json: {
						provisioned: true,
						slug: "acme",
						organizationId,
						descopeTenantId: "T-acme",
					},
				}),
			);
			const intentId = "i".repeat(43);
			const createIntent = vi.fn(async () => ({
				intentId,
				authorizeUrl: `https://auth.tedix.dev/tedix/session/authorize?intent=${intentId}`,
				expiresAt: Math.floor(Date.now() / 1000) + 600,
			}));
			const exchangeCode = vi.fn(async () => ({
				kind: "session" as const,
				tenantId: "T-acme",
				subject: "user-acme",
				sessionJwt: "custom-session",
				expiresAt: Math.floor(Date.now() / 1000) + 600,
			}));
			const env = {
				...assetsReturning("shell"),
				API_SERVICE: { fetch: apiFetch },
				OS_SESSION_BROKER: { createIntent, exchangeCode },
			};
			const start = await handleOsRequest(
				new Request(
					"https://share.example.com/auth/session-broker/start?redirect_to=%2Fs%2Fpermanent-link",
					{ headers: { "Sec-Fetch-Site": "same-origin" } },
				),
				env,
			);
			expect(start.status).toBe(302);
			expect(createIntent).toHaveBeenCalledWith(
				expect.objectContaining({
					customHost: { organizationId: "org-acme", tenantId: "T-acme" },
					tenantId: "T-acme",
					targetOrigin: "https://share.example.com",
					redirectPath: "/s/permanent-link",
				}),
			);
			if (transferred) organizationId = "org-other";
			const callback = await handleOsRequest(
				new Request(
					`https://share.example.com/auth/session-broker/callback?intent=${intentId}&code=${"c".repeat(43)}`,
					{
						headers: {
							Cookie: start.headers.getSetCookie()[0]!.split(";")[0]!,
						},
					},
				),
				env,
			);
			expect(apiFetch).toHaveBeenCalledTimes(2);
			if (transferred) {
				expect(exchangeCode).not.toHaveBeenCalled();
				expect(callback.headers.get("Location")).toContain(
					"error=invalid_request",
				);
			} else {
				expect(callback.headers.get("Location")).toBe("/s/permanent-link");
				expect(exchangeCode).toHaveBeenCalledWith(
					expect.objectContaining({
						customHost: { organizationId: "org-acme", tenantId: "T-acme" },
					}),
				);
				const cookie = callback.headers
					.getSetCookie()
					.find((c) => c.startsWith("__Host-tedix-os-session=custom-session"))!;
				expect(cookie).toContain("Secure; HttpOnly; SameSite=Lax");
				expect(cookie).not.toContain("Domain=");
			}
		},
	);
});

describe("version-bound public OS release manifest", () => {
	it("answers on every host before tenant resolution and never serves assets", async () => {
		const env = {
			...assetsReturning("must not serve asset"),
			GIT_SHA: "b".repeat(40),
			RELEASE_REPOSITORY: "fictional/product",
			SHIP_RUN_ID: "23456",
		};
		for (const host of [
			"https://os.example.test",
			"https://fixture.os.example.test",
		]) {
			const response = await handleOsRequest(
				new Request(`${host}/release-manifest.json?surface=caller`, {
					headers: { "X-Ship-Run-Id": "999" },
				}),
				env,
				() => {
					throw new Error("manifest must not resolve tenant");
				},
			);
			expect(response.status).toBe(200);
			expect(response.headers.get("Cache-Control")).toBe("private, no-store");
			expect(await response.json()).toEqual({
				repository: "fictional/product",
				commitSha: "b".repeat(40),
				surface: "os",
				deploymentRunId: 23456,
			});
		}
	});
	it("fails closed on missing metadata or non-GET with no asset fallback", async () => {
		for (const method of ["GET", "POST"]) {
			const response = await handleOsRequest(
				new Request("https://os.example.test/release-manifest.json", {
					method,
				}),
				assetsReturning("must not serve asset"),
				() => {
					throw new Error("manifest must not resolve tenant");
				},
			);
			expect(response.status).toBe(method === "GET" ? 503 : 405);
			expect(response.headers.get("Cache-Control")).toBe("private, no-store");
		}
	});
});
