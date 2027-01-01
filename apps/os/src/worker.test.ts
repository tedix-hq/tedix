// @vitest-environment node
import {
	repositoryCandidateDocKey,
	repositoryCandidateRoomName,
} from "@tedix/api-contract/utils/repository-candidate";
import { OIDC_SESSION_COOKIE } from "@tedix/auth/oidc-cookies";
import { signedOutCookie } from "@tedix/auth/product-session-cookies";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import * as jwt from "@tedix/auth/jwt";
import type { SessionBrokerRpc } from "@tedix/auth/session-broker";
import {
	LOCAL_DEMO_PROJECT_ID,
	LOCAL_DEMO_TENANT_ID,
	LOCAL_DEMO_TOKEN,
} from "@tedix/auth/local-demo";
import {
	CLI_BROKER_SESSION_COOKIE,
	OS_BROKER_SESSION_COOKIE,
} from "./auth/session-broker";
import { handleOsRequest, type OsRouterEnv } from "./worker";
import { oldDesktopAppPage } from "./os-worker-responses";
import type { TenantResolver } from "./os-worker-tenant-resolution";
import { authenticateWidgetBridge } from "./os-worker-mcp-bridge";

const TENANT_ORIGIN = "https://acme.os.tedix.dev";
const LAUNCHER_ORIGIN = "https://os.tedix.dev";
const CUSTOM_ORIGIN = "https://share.example.com";
const HOST_SESSION = "header.eyJkY3QiOiJULWhvc3Qtb3JnIn0.signature";
const OTHER_SESSION = "header.eyJkY3QiOiJULW90aGVyIn0.signature";
const HOST_COOKIE = `${OS_BROKER_SESSION_COOKIE}=${HOST_SESSION}`;
const OTHER_COOKIE = `${OS_BROKER_SESSION_COOKIE}=${OTHER_SESSION}`;
const SHARE_ID = "AbCdEfGhIjKlMnOpQrStUv";
const SHARE_PATH = `/s/${SHARE_ID}`;

function rpcPost(url: string, headers: HeadersInit, body = "{}") {
	return new Request(url, { method: "POST", headers, body });
}

function assetsReturning(body = "shell"): OsRouterEnv {
	return {
		ASSETS: {
			fetch: async () =>
				new Response(body, {
					headers: { "Content-Type": "text/html; charset=utf-8" },
				}),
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

const provisioned: TenantResolver = async () => ({
	provisioned: true,
	descopeTenantId: "T-host-org",
});

function tenantRequest(path: string, env: OsRouterEnv, init?: RequestInit) {
	return handleOsRequest(
		new Request(`${TENANT_ORIGIN}${path}`, init),
		env,
		provisioned,
	);
}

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

function mockSession(sub: string, dct: string, exp = CLAIMS.exp) {
	const spy = vi
		.spyOn(jwt, "validateToken")
		.mockResolvedValue({ ...CLAIMS, sub, dct, exp });
	onTestFinished(() => spy.mockRestore());
}

function recordingApi(
	respond: (request: Request) => Response = () => Response.json({}),
): OsRouterEnv & { seen: Request[] } {
	const seen: Request[] = [];
	return {
		seen,
		...assetsReturning(),
		API_SERVICE: {
			fetch: async (request: Request) => {
				seen.push(request);
				return respond(request);
			},
		},
	};
}

it("refuses only Mac apps older than the oldest supported release", () => {
	const refused = (version: string, system = "Macintosh") =>
		Boolean(
			oldDesktopAppPage(
				new Request("https://acme.os.tedix.dev/", {
					headers: {
						"User-Agent": `Mozilla/5.0 (${system}) TedixDesktop/${version}`,
					},
				}),
			),
		);
	for (const version of ["0.1.1", "0.1.120", "0.1.120-nightly.20261211.1"])
		expect(refused(version)).toBe(true);
	for (const version of ["0.1.0", "0.1.121", "0.1.1000", "0.2.0", "1.1.5"])
		expect(refused(version)).toBe(false);
	expect(refused("0.1.1", "X11; Linux x86_64")).toBe(false);
});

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
		tenantRequest(
			"/auth/descope/v1/outbound/oauth/connect",
			{ ...env, DESCOPE_PROJECT_ID: "project" },
			{
				method: "POST",
				headers: { Cookie: HOST_COOKIE, "Content-Type": "application/json" },
				body: JSON.stringify({
					appId: "acme-api",
					tenantId,
					tenantLevel: true,
					options: { redirectUrl: `${TENANT_ORIGIN}/oauth/callback` },
				}),
			},
		);

	it("rejects a tenant target that differs from the workspace hostname", async () => {
		const response = await connect("T-other-org", {
			...assetsReturning(),
			API_SERVICE,
		});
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
					Cookie: HOST_COOKIE,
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
			{ ...assetsReturning(), API_SERVICE },
			provisioned,
		);
		expect(response.status).toBe(401);
	});
});

describe("signing out of Tedix OS", () => {
	const session = (iat: number, dct?: string) =>
		`header.${btoa(JSON.stringify({ sub: "user-1", iat, dct })).replace(/=+$/, "")}.signature`;
	const nameAndValue = (cookie: string) =>
		cookie.split(";")[0]!.split("=", 2) as [string, string];

	it.each([
		["an organization", TENANT_ORIGIN, "/"],
		[
			"the create-organization page",
			TENANT_ORIGIN,
			"/account/onboarding?new=1",
		],
		["the chooser", LAUNCHER_ORIGIN, "/account/organizations"],
	])(
		"from %s ends the sessions of the chooser and the organization",
		async (_, origin, page) => {
			const now = Math.floor(Date.now() / 1000);
			mockSession("user-1", "T-host-org", now + 600);
			const env = {
				...recordingApi(),
				OS_SESSION_BROKER: SESSION_BROKER,
				DESCOPE_PROJECT_ID: "project",
			};
			// Host-only cookies per OS host, as a browser keeps them.
			const jar = new Map(
				[TENANT_ORIGIN, LAUNCHER_ORIGIN].map((host) => [
					host,
					new Map<string, string>(),
				]),
			);
			const signIn = (issuedAt: number) => {
				jar
					.get(TENANT_ORIGIN)!
					.set(OS_BROKER_SESSION_COOKIE, session(issuedAt, "T-host-org"));
				jar
					.get(LAUNCHER_ORIGIN)!
					.set(OS_BROKER_SESSION_COOKIE, session(issuedAt));
				jar
					.get(LAUNCHER_ORIGIN)!
					.set(CLI_BROKER_SESSION_COOKIE, session(issuedAt));
			};
			const open = (host: string, path: string, headers = {}) =>
				handleOsRequest(
					new Request(`${host}${path}`, {
						headers: {
							Cookie: [...jar.get(host)!]
								.map(([name, value]) => `${name}=${value}`)
								.join("; "),
							...headers,
						},
					}),
					env,
					provisioned,
				);
			const signedIn = async () => {
				const answers = await Promise.all([
					open(LAUNCHER_ORIGIN, "/auth/session-broker/status"),
					open(LAUNCHER_ORIGIN, "/cli/session-broker/status"),
					open(TENANT_ORIGIN, "/auth/session-broker/status"),
				]);
				return Promise.all(
					answers.map(
						async (answer) =>
							((await answer.json()) as { authenticated: boolean })
								.authenticated,
					),
				);
			};
			const openOrganization = () =>
				open(TENANT_ORIGIN, "/", {
					Accept: "text/html",
					"Sec-Fetch-Dest": "document",
					"Sec-Fetch-Mode": "navigate",
				});

			signIn(now - 60);
			expect(await signedIn()).toEqual([true, true, true]);
			expect((await openOrganization()).status).toBe(200);

			const start = await open(
				origin,
				"/auth/session-broker/start?operation=logout",
				{ Referer: `${origin}${page}`, "Sec-Fetch-Site": "same-origin" },
			);
			expect(start.status).toBe(302);
			for (const cookie of start.headers.getSetCookie()) {
				const [name, value] = nameAndValue(cookie);
				if (value) jar.get(origin)!.set(name, value);
				else jar.get(origin)!.delete(name);
			}
			// The auth host answers the same navigation with the shared marker.
			const [marker, signedOutAt] = nameAndValue(signedOutCookie(now, 60));
			for (const cookies of jar.values()) cookies.set(marker, signedOutAt);

			// Twice: a reload must not bring the session back.
			for (let visit = 0; visit < 2; visit++) {
				expect(await signedIn()).toEqual([false, false, false]);
				const bounce = await openOrganization();
				expect(bounce.status).toBe(302);
				expect(bounce.headers.get("Location")).toContain(
					"/auth/session-broker/continue",
				);
			}

			signIn(now);
			expect(await signedIn()).toEqual([true, true, true]);
		},
	);

	it("requires sign-in on a custom host after the browser signs out elsewhere", async () => {
		const now = Math.floor(Date.now() / 1000);
		mockSession("user-1", "T-host-org", now + 600);
		const token = session(now - 60, "T-host-org");
		const active = vi.fn().mockResolvedValue(true);
		const env = {
			...recordingApi(() =>
				Response.json({
					json: {
						provisioned: true,
						slug: "alpha",
						organizationId: "org-alpha",
						descopeTenantId: "T-host-org",
					},
				}),
			),
			OS_SESSION_BROKER: { ...SESSION_BROKER, customSessionActive: active },
			DESCOPE_PROJECT_ID: "project",
		};
		const reload = () =>
			handleOsRequest(
				new Request(CUSTOM_ORIGIN + "/", {
					headers: {
						Cookie: OS_BROKER_SESSION_COOKIE + "=" + token,
						Accept: "text/html",
						"Sec-Fetch-Dest": "document",
						"Sec-Fetch-Mode": "navigate",
					},
				}),
				env,
			);
		expect((await reload()).status).toBe(200);
		expect(active).toHaveBeenCalledWith(CUSTOM_ORIGIN, token);
		active.mockResolvedValue(false);
		const response = await reload();
		expect(response.status).toBe(302);
		expect(response.headers.get("Location")).toContain(
			"/auth/session-broker/continue",
		);
		active.mockRejectedValue(new Error("offline"));
		expect((await reload()).status).toBe(503);
	});

	it("ignores a sign-out time in the future", async () => {
		mockSession("user-1", "T-host-org");
		const [marker] = nameAndValue(signedOutCookie(0, 60));
		const response = await tenantRequest(
			"/auth/session-broker/status",
			{ ...recordingApi(), DESCOPE_PROJECT_ID: "project" },
			{
				headers: {
					Cookie: `${OS_BROKER_SESSION_COOKIE}=${session(1, "T-host-org")}; ${marker}=99999999999`,
				},
			},
		);
		expect(await response.json()).toMatchObject({ authenticated: true });
	});
});

describe("Tedix OS origin router", () => {
	it("serves a permanent share address signed out and preserves it through sign-in", async () => {
		const env = {
			...recordingApi(),
			OS_SESSION_BROKER: SESSION_BROKER,
		};
		const headers = {
			Accept: "text/html",
			"Sec-Fetch-Dest": "document",
			"Sec-Fetch-Mode": "navigate",
			"Sec-Fetch-Site": "cross-site",
		};
		const navigate = (path: string) => tenantRequest(path, env, { headers });
		expect((await navigate(SHARE_PATH)).status).toBe(200);
		const document = await navigate(`${SHARE_PATH}/launch-brief`);
		expect(document.status).toBe(200);
		expect(await document.text()).toContain("shell");
		expect(Object.fromEntries(document.headers)).toMatchObject({
			"cache-control": "private, no-store",
			"x-frame-options": "DENY",
			"x-content-type-options": "nosniff",
			"x-robots-tag": "noindex, nofollow, noarchive",
		});
		expect(env.seen).toHaveLength(2);
		const preview = env.seen.at(-1)!;
		expect(new URL(preview.url).pathname).toBe("/os-shared/preview");
		expect(preview.headers.get("X-Tedix-Tenant-Id")).toBe("T-host-org");
		expect(preview.headers.get("Cookie")).toBeNull();
		expect(await preview.json()).toEqual({ id: SHARE_ID });

		expect((await navigate("/images/share-preview.png")).status).toBe(200);
		expect((await navigate("/s/not-an-id")).status).toBe(302);
		const signInPath = `${SHARE_PATH}?sign-in`;
		const signIn = await navigate(signInPath);
		expect(signIn.status).toBe(302);
		const bounce = new URL(signIn.headers.get("Location")!);
		expect(bounce.pathname).toBe("/auth/session-broker/continue");
		expect(bounce.searchParams.get("redirect_to")).toBe(signInPath);
	});

	it("opens share links on a local copy as its owner, and nowhere else", async () => {
		const env = {
			...recordingApi(),
			DESCOPE_PROJECT_ID: LOCAL_DEMO_PROJECT_ID,
			TEDIX_LOCAL_DEMO_ENABLED: "true",
		};
		const open = async (origin: string, path: string) => {
			await handleOsRequest(
				rpcPost(`${origin}/api/os-shared/${path}`, {
					Authorization: "Bearer untrusted",
				}),
				env,
				provisioned,
			);
			const { headers } = env.seen.pop()!;
			return [headers.get("X-Tedix-Tenant-Id"), headers.get("Authorization")];
		};
		for (const origin of [
			"http://localhost:3141",
			"http://local-tedix.localhost:3141",
		]) {
			expect(await open(origin, "open")).toEqual([
				LOCAL_DEMO_TENANT_ID,
				`Bearer ${LOCAL_DEMO_TOKEN}`,
			]);
			expect(await open(origin, "app/open")).toEqual([
				LOCAL_DEMO_TENANT_ID,
				null,
			]);
		}
		expect(await open(TENANT_ORIGIN, "open")).toEqual(["T-host-org", null]);
	});

	it("forwards only the recipient's host session to share APIs", async () => {
		const env = recordingApi();
		const open = async (
			path: string,
			cookie?: string,
			resolver = provisioned,
		) => {
			const headers = new Headers({ "Content-Type": "application/json" });
			if (cookie) {
				headers.set("Cookie", cookie);
				headers.set("Authorization", "Bearer untrusted");
			}
			const response = await handleOsRequest(
				rpcPost(
					`${TENANT_ORIGIN}/api/os-shared/${path}`,
					headers,
					JSON.stringify({ id: SHARE_ID }),
				),
				env,
				resolver,
			);
			expect(response.status).toBe(200);
			const proxied = env.seen.pop()!;
			expect(new URL(proxied.url).pathname).toBe(`/os-shared/${path}`);
			expect(proxied.headers.get("Authorization")).toBeNull();
			return proxied.headers;
		};
		const signedOut = await open("open");
		expect(signedOut.get("X-Tedix-Tenant-Id")).toBe("T-host-org");
		expect(signedOut.get("Cookie")).toBeNull();
		expect((await open("open", HOST_COOKIE)).get("Cookie")).toBe(
			`DS=${HOST_SESSION}`,
		);
		expect((await open("open", OTHER_COOKIE)).get("Cookie")).toBeNull();
		expect((await open("app/open", HOST_COOKIE)).get("Cookie")).toBeNull();

		const oidcCookie = `${OIDC_SESSION_COOKIE}=oidc-session`;
		const oidc = await open(
			"open",
			`${oidcCookie}; ${HOST_COOKIE}; other=1`,
			async () => ({
				provisioned: true,
				identityProvider: "oidc",
				organizationId: "org-acme",
			}),
		);
		expect(oidc.get("Cookie")).toBe(oidcCookie);
		expect(oidc.get("X-Tedix-Tenant-Id")).toBe("org-acme");
	});

	it("rejects a cross-site broker start before creating an intent", async () => {
		createIntent.mockClear();
		const response = await tenantRequest(
			"/auth/session-broker/start",
			{ ...assetsReturning(), API_SERVICE, OS_SESSION_BROKER: SESSION_BROKER },
			{ headers: { "Sec-Fetch-Site": "cross-site" } },
		);
		expect(response.status).toBe(403);
		expect(createIntent).not.toHaveBeenCalled();
	});

	it("uses the launcher product session and does not assert a tenant", async () => {
		const env = recordingApi();
		const response = await handleOsRequest(
			rpcPost(`${LAUNCHER_ORIGIN}/api/rpc/userProfile/getMine`, {
				Authorization: "Bearer attacker-selected",
				Cookie: `${OS_BROKER_SESSION_COOKIE}=broker-jwt; keep=value`,
			}),
			env,
		);
		expect(response.status).toBe(200);
		expect(env.seen).toHaveLength(1);
		expect(env.seen[0]?.headers.get("Authorization")).toBeNull();
		expect(env.seen[0]?.headers.get("Cookie")).toBe(
			"keep=value; DS=broker-jwt",
		);
		expect(env.seen[0]?.headers.get("X-Tedix-Tenant-Id")).toBeNull();
	});

	it("forwards a dictation upload's body and kernel token", async () => {
		const env = recordingApi();
		const response = await tenantRequest("/api/kernel/voice/transcribe", env, {
			method: "POST",
			headers: { Cookie: HOST_COOKIE, Authorization: "Bearer kernel-token" },
			body: "audio",
		});
		expect(response.status).toBe(200);
		const proxied = env.seen[0]!;
		expect(proxied.headers.get("Authorization")).toBe("Bearer kernel-token");
		expect(proxied.headers.get("Cookie")).toBe(`DS=${HOST_SESSION}`);
		expect(await proxied.text()).toBe("audio");
	});

	it("lets a POST outside /api reach the asset binding with its body unread", async () => {
		const response = await tenantRequest(
			"/rpc/workInteractions/listAudit",
			{
				API_SERVICE,
				MCP_SERVICE: { fetch: vi.fn() },
				DESCOPE_PROJECT_ID: "P-test",
				ASSETS: {
					fetch: async (request) => new Response(new Request(request).body),
				},
			},
			{
				method: "POST",
				headers: { Cookie: HOST_COOKIE },
				body: "request-body",
			},
		);
		expect(await response.text()).toBe("request-body");
	});

	it("allows only named launcher bootstrap verbs to use an initial Descope session", async () => {
		const env = recordingApi();
		const bearer = { Authorization: "Bearer just-issued-descope-jwt" };
		const call = (path: string, headers: HeadersInit = bearer) =>
			handleOsRequest(rpcPost(`${LAUNCHER_ORIGIN}${path}`, headers), env);
		for (const path of [
			"/api/rpc/organizations/getMyOrganization",
			"/cli/api/rpc/organizations/getMyOrganization",
			"/api/rpc/organizations/stageMultiOrgMcpConsent",
		]) {
			const response = await call(path, { ...bearer, Cookie: "DS=stale" });
			expect(response.status, path).toBe(200);
			expect(env.seen.at(-1)?.headers.get("Authorization")).toBe(
				bearer.Authorization,
			);
			expect(env.seen.at(-1)?.headers.get("Cookie")).toBeNull();
		}
		env.seen.length = 0;
		for (const path of [
			"/api/rpc/organizations/revokeMultiOrgMcpConsent",
			"/cli/api/rpc/organizations/stageMultiOrgMcpConsent",
		]) {
			expect((await call(path)).status, path).toBe(401);
		}
		const cookieOnly = await call("/api/rpc/organizations/listOsMine", {
			Cookie: "DS=initial-descope-jwt",
		});
		expect(cookieOnly.status).toBe(401);
		expect(env.seen).toHaveLength(0);
	});

	it("keeps the CLI picker session isolated from OS launcher and tenant APIs", async () => {
		const env = recordingApi();
		const call = (url: string, cookie: string) =>
			handleOsRequest(rpcPost(url, { Cookie: cookie }), env, provisioned);
		const listMine = `${LAUNCHER_ORIGIN}/cli/api/rpc/organizations/listMine`;
		const cliCookie = `${CLI_BROKER_SESSION_COOKIE}=cli-jwt`;
		const tenantApi = `${TENANT_ORIGIN}/api/rpc/osWorkspaces/list`;
		expect((await call(listMine, HOST_COOKIE)).status).toBe(401);
		expect((await call(tenantApi, cliCookie)).status).toBe(401);
		expect((await call(listMine, cliCookie)).status).toBe(200);
		expect(env.seen).toHaveLength(1);
		expect(env.seen[0]?.headers.get("Cookie")).toBe("DS=cli-jwt");
	});

	it("serves a matching tenant session despite a stale DS cookie, without mutating cookies", async () => {
		const response = await tenantRequest(
			"/",
			{ ...assetsReturning(), API_SERVICE },
			{
				headers: {
					Accept: "text/html",
					Cookie: `DS=${OTHER_SESSION}; ${HOST_COOKIE}`,
				},
			},
		);
		expect(response.status).toBe(200);
		await expect(response.text()).resolves.toBe("shell");
		expect(response.headers.getSetCookie()).toHaveLength(0);
		const apex = await handleOsRequest(
			new Request(LAUNCHER_ORIGIN),
			assetsReturning(),
		);
		expect(apex.headers.getSetCookie()).toHaveLength(0);
	});

	it("refuses unprovisioned or unresolvable hosts before assets or the API proxy", async () => {
		const assetFetch = vi.fn();
		const apiFetch = vi.fn();
		const env = {
			ASSETS: { fetch: assetFetch },
			API_SERVICE: { fetch: apiFetch },
		};
		for (const [host, resolver, status] of [
			["squatter", unprovisioned, 404],
			["anyone", failing, 503],
		] as const) {
			for (const path of ["/", "/api/rpc/anything"]) {
				const response = await handleOsRequest(
					new Request(`https://${host}.os.tedix.dev${path}`, {
						headers: { Cookie: HOST_COOKIE },
					}),
					env,
					resolver,
				);
				expect(response.status, `${host}${path}`).toBe(status);
			}
		}
		expect(assetFetch).not.toHaveBeenCalled();
		expect(apiFetch).not.toHaveBeenCalled();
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
		const env = recordingApi();
		const path = "/rpc/kernelRuntime/listConversations?x=1";
		const response = await tenantRequest(`/api${path}`, env, {
			method: "POST",
			headers: {
				...forged,
				Authorization: "Bearer attacker-selected",
				Cookie: `DS=stale; keep=value; ${HOST_COOKIE}`,
				"X-Tedix-Tenant-Id": "T-evil",
			},
			body: '{"limit":2}',
		});
		expect(response.status).toBe(200);
		expect(env.seen).toHaveLength(1);
		const proxied = env.seen[0]!;
		expect(proxied.url).toBe(`https://api${path}`);
		expect(proxied.method).toBe("POST");
		expect(await proxied.text()).toBe('{"limit":2}');
		expect(proxied.headers.get("Authorization")).toBeNull();
		expect(proxied.headers.get("Cookie")).toBe(
			`keep=value; DS=${HOST_SESSION}`,
		);
		expect(proxied.headers.get("X-Tedix-Tenant-Id")).toBe("T-host-org");
		for (const name of Object.keys(forged)) {
			expect(proxied.headers.get(name), name).toBeNull();
		}
	});

	const partPath = "/workspace-file-uploads/org-1/ws-1/res-1/1?exp=123&sig=abc";
	const partRoute = `/api${partPath}`;

	it("proxies signed workspace-file part PUTs without a session, body intact", async () => {
		const env = recordingApi();
		const response = await tenantRequest(partRoute, env, {
			method: "PUT",
			headers: {
				Cookie: "keep=value",
				Authorization: "Bearer ambient",
				"Content-Type": "application/octet-stream",
			},
			body: "part-bytes",
		});
		expect(response.status).toBe(200);
		expect(env.seen).toHaveLength(1);
		const proxied = env.seen[0]!;
		expect(proxied.url).toBe(`https://api${partPath}`);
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
		const env = recordingApi(() => {
			expect(drained).toBe(true);
			return new Response("gone", { status: 404 });
		});
		const response = await tenantRequest(partRoute, env, {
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
		} as RequestInit);
		expect(response.status).toBe(404);

		const oversized = recordingApi();
		const tooLarge = await tenantRequest(partRoute, oversized, {
			method: "PUT",
			body: new Uint8Array(8 * 1024 * 1024 + 1),
		});
		expect(tooLarge.status).toBe(413);
		expect(oversized.seen).toHaveLength(0);
	});

	it("drains an oRPC body before apps/api answers 429 or 401 unread", async () => {
		// Production: getFile hit an immediate 429 and workerd then faulted the
		// forwarded stream ("Can't read from request stream after response").
		for (const status of [429, 401]) {
			let drained = false;
			const env = recordingApi(() => {
				expect(drained).toBe(true);
				return new Response("early", { status });
			});
			const response = await tenantRequest(
				"/api/rpc/osWorkspaces/resources/getFile",
				env,
				{
					method: "POST",
					headers: { Cookie: HOST_COOKIE },
					body: new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(new TextEncoder().encode('{"json":{}}'));
						},
						pull(controller) {
							drained = true;
							controller.close();
						},
					}),
					duplex: "half",
				} as RequestInit,
			);
			expect(response.status).toBe(status);
			expect(await env.seen[0]!.text()).toBe('{"json":{}}');
		}

		const oversized = recordingApi();
		const tooLarge = await tenantRequest("/api/rpc/anything", oversized, {
			method: "POST",
			headers: { Cookie: HOST_COOKIE, "Content-Length": "33554433" },
			body: "{}",
		});
		expect(tooLarge.status).toBe(413);
		expect(oversized.seen).toHaveLength(0);
	});

	it("refuses a mismatched product session before the API binding", async () => {
		const env = recordingApi();
		const response = await tenantRequest("/api/rpc/anything", env, {
			method: "POST",
			headers: { Cookie: OTHER_COOKIE },
		});
		expect(response.status).toBe(401);
		expect(env.seen).toHaveLength(0);
	});

	it("refuses a hostname outside the managed OS suffix", async () => {
		const assetFetch = vi.fn();
		const response = await handleOsRequest(
			new Request("https://evil.example.com/"),
			{ ASSETS: { fetch: assetFetch } },
		);
		expect(response.status).toBe(404);
		// The shell must not be reachable at all — not merely unauthenticated.
		expect(assetFetch).not.toHaveBeenCalled();
	});

	it("privately caches only successful hashed static code", async () => {
		const immutable = "private, max-age=31536000, immutable";
		const noStore = "private, no-store";
		const script = "/assets/os-AbCd1234.js";
		for (const [path, mime, cache, setCookie] of [
			[script, "text/javascript; charset=utf-8", immutable],
			["/assets/work-AbCd1234.css", "text/css", immutable],
			["/assets/os.js", "text/javascript", noStore],
			[script, "text/javascript", noStore, "session=value"],
			[`${script}?private=1`, "text/javascript", noStore],
		] as const) {
			const headers = new Headers({ "Content-Type": mime });
			if (setCookie) headers.set("Set-Cookie", setCookie);
			const response = await handleOsRequest(
				new Request(`${TENANT_ORIGIN}${path}`),
				{ ASSETS: { fetch: async () => new Response("body", { headers }) } },
			);
			expect(response.headers.get("Cache-Control"), path).toBe(cache);
		}
	});

	it("sends the build's compressed script only to a browser that reads it", async () => {
		const env = {
			ASSETS: {
				fetch: async (request: Request) =>
					new Response(request.url.endsWith(".br") ? "packed" : "plain", {
						headers: { "Content-Type": "text/javascript" },
					}),
			},
		};
		const load = (accepts: string) =>
			handleOsRequest(
				new Request(`${TENANT_ORIGIN}/assets/os-AbCd1234.js`, {
					headers: { "Accept-Encoding": accepts },
				}),
				env,
			);
		const packed = await load("gzip, br");
		expect(await packed.text()).toBe("packed");
		expect(packed.headers.get("Content-Encoding")).toBe("br");
		expect(packed.headers.get("Content-Type")).toContain("text/javascript");
		expect(packed.headers.get("Cache-Control")).toContain("immutable");
		const plain = await load("gzip");
		expect(await plain.text()).toBe("plain");
		expect(plain.headers.has("Content-Encoding")).toBe(false);
	});

	it("serves another release's assets on a shell fallback without looking up data or unversioned paths", async () => {
		const get = vi.fn(async (key: string) =>
			key.startsWith("assets/route-12345678.")
				? { body: new Response("export {}").body! }
				: null,
		);
		const load = (path: string) =>
			handleOsRequest(
				new Request("https://tedix.os.tedix.dev/assets/" + path),
				{ ...assetsReturning(), OS_SCRIPTS: { get } },
			);
		const script = await load("route-12345678.js");
		expect(await script.text()).toBe("export {}");
		expect(script.headers.get("Content-Type")).toContain("javascript");
		expect((await load("gone-12345678.js")).status).toBe(404);
		await load("main.js");
		await load("private/route-12345678.js");
		await load("main-12345678.html");
		expect(
			(await load("route-12345678.css")).headers.get("Content-Type"),
		).toContain("text/css");
		expect(
			(await load("route-12345678.woff2")).headers.get("Content-Type"),
		).toBe("font/woff2");
		expect(get.mock.calls).toEqual([
			["assets/route-12345678.js"],
			["assets/gone-12345678.js"],
			["assets/route-12345678.css"],
			["assets/route-12345678.woff2"],
		]);
	});

	it("answers a missing hashed build asset with 404, never the shell or a 500", async () => {
		for (const fetchAsset of [
			assetsReturning().ASSETS.fetch,
			async () =>
				new Response("missing", {
					status: 404,
					headers: { "Content-Type": "text/javascript" },
				}),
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
		const env = { ...assetsReturning("sandbox proxy"), API_SERVICE };
		const iframe = (path: string) =>
			tenantRequest(path, env, {
				headers: { Accept: "text/html", "Sec-Fetch-Dest": "iframe" },
			});
		expect((await iframe("/sandbox_proxy")).status).toBe(200);
		const proxy = await iframe("/sandbox_proxy.html?csp=%7B%7D");
		expect(await proxy.text()).toBe("sandbox proxy");
		expect(proxy.headers.get("X-Frame-Options")).toBe("SAMEORIGIN");
		expect(proxy.headers.get("Content-Security-Policy")).toBe(
			"frame-ancestors 'self'",
		);
		const ordinary = await iframe("/sandbox_proxy.html/other");
		expect(ordinary.status).toBe(302);
		expect(ordinary.headers.get("X-Frame-Options")).toBe("DENY");
	});
});

describe("collaboration socket routing", () => {
	const gadgetId = "44444444-4444-4444-8444-444444444444";
	const workspaceKey = "workspace:ws-1";

	function upgrade(
		env: OsRouterEnv,
		scope: string,
		key: string,
		headers: Record<string, string> = { Authorization: "Bearer session" },
	) {
		return tenantRequest(`/collab/${scope}/${encodeURIComponent(key)}`, env, {
			headers: { Upgrade: "websocket", ...headers },
		});
	}

	function collabEnv(respond: (request: Request) => Response) {
		const roomRequests: Request[] = [];
		const roomNames: string[] = [];
		return {
			...recordingApi(respond),
			roomRequests,
			roomNames,
			COLLAB_ROOM: {
				idFromName: (name: string) => {
					roomNames.push(name);
					return name;
				},
				get: () => ({
					fetch: async (request: Request) => {
						roomRequests.push(request);
						// Node's Response constructor does not accept a 101.
						return new Response("room-upgrade");
					},
				}),
			},
		};
	}

	it("does not enable the local demo credential on a non-loopback origin", async () => {
		const env = {
			...collabEnv(() =>
				Response.json({
					json: {
						provisioned: true,
						slug: "acme",
						descopeTenantId: "T-host-org",
					},
				}),
			),
			DESCOPE_PROJECT_ID: LOCAL_DEMO_PROJECT_ID,
			TEDIX_LOCAL_DEMO_ENABLED: "true",
		};
		const response = await handleOsRequest(
			new Request(
				"https://example.com/collab/ws-1/output%3A11111111-1111-4111-8111-111111111111",
				{ headers: { Upgrade: "websocket" } },
			),
			env,
		);

		expect(response.status).toBe(401);
		expect(env.seen).toHaveLength(1);
		expect(new URL(env.seen[0]!.url).pathname).toBe(
			"/rpc/osTenant/resolveHostname",
		);
		expect(env.roomRequests).toHaveLength(0);
	});

	it("admits a runtime app room through the app's own read", async () => {
		const env = collabEnv(() =>
			Response.json({
				json: { gadget: { id: gadgetId, workspaceId: "ws-1" } },
			}),
		);
		const response = await upgrade(env, "ws-1", `app:${gadgetId}`, {
			"X-API-Key": "sk_external",
		});
		await expect(response.text()).resolves.toBe("room-upgrade");
		expect(new URL(env.seen[0]!.url).pathname).toMatch(
			/osWorkspaces\/gadgets\/get$/,
		);
		expect(env.roomNames).toEqual([`acme:ws-1:app:${gadgetId}`]);
	});

	it("forwards the document's suggestion name from the authorized output read", async () => {
		mockSession("member", "T-host-org");
		const env = collabEnv((request) =>
			new URL(request.url).pathname.endsWith("/osWorkspaces/outputs/get")
				? Response.json({
						json: {
							output: { workspaceId: "ws-1" },
							suggestionAuthorName: "李 Kai",
						},
					})
				: new Response(null, { status: 403 }),
		);
		const response = await upgrade(
			{ ...env, DESCOPE_PROJECT_ID: "project" },
			"ws-1",
			`output:${gadgetId}`,
			{
				Authorization: "Bearer session",
				"X-Tedix-Collab-Access": '{"suggestionAuthorName":"Spoofed"}',
			},
		);
		await expect(response.text()).resolves.toBe("room-upgrade");
		expect(await env.seen[0]!.json()).toMatchObject({
			json: { outputId: gadgetId, includeSuggestionAuthorName: true },
		});
		expect(
			JSON.parse(env.roomRequests[0]!.headers.get("X-Tedix-Collab-Access")!),
		).toMatchObject({ userId: "member", suggestionAuthorName: "李 Kai" });
	});

	it.each(["build", "use", null])(
		"admits a document socket only with edit access (%s)",
		async (role) => {
			mockSession("colleague", "T-host-org");
			const env = collabEnv(() =>
				Response.json({
					roles: { colleague: role },
					names: { colleague: "Jo" },
				}),
			);
			const key = `doc-live:${gadgetId}`;
			const response = await handleOsRequest(
				new Request(`${TENANT_ORIGIN}/collab/ws-1/${encodeURIComponent(key)}`, {
					headers: {
						Upgrade: "websocket",
						Authorization: "Bearer session",
						"X-Tedix-Collab-Access": '{"userId":"owner"}',
					},
				}),
				{ ...env, DESCOPE_PROJECT_ID: "project" },
				async () => ({
					provisioned: true,
					descopeTenantId: "T-host-org",
					organizationId: "org-1",
				}),
			);
			expect(env.seen.map((request) => new URL(request.url).pathname)).toEqual([
				"/__internal/workspace-session-access",
			]);
			const document = { organizationId: "org-1", outputId: gadgetId };
			expect(await env.seen[0]!.json()).toEqual({
				workspaceId: "ws-1",
				userIds: ["colleague"],
				includeNames: true,
				document,
			});
			if (role !== "build") {
				expect(response.status).toBe(403);
				expect(env.roomNames).toEqual([]);
				return;
			}
			expect(await response.text()).toBe("room-upgrade");
			expect(env.roomNames).toEqual([`acme:ws-1:${key}`]);
			const headers = env.roomRequests[0]!.headers;
			expect(headers.get("Authorization")).toBeNull();
			expect(JSON.parse(headers.get("X-Tedix-Collab-Access")!)).toEqual({
				workspaceId: "ws-1",
				userId: "colleague",
				role: "build",
				document,
				suggestionAuthorName: "Jo",
			});
		},
	);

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
			const env = collabEnv((request) => {
				const path = new URL(request.url).pathname;
				if (path.endsWith("/userSettings/getContext"))
					return Response.json({
						json: { organization: { id: scope.organizationId } },
					});
				if (path.endsWith("/members/listMembers"))
					return Response.json({
						json: { data: [{ descopeUserId: "owner", name: "Owner" }] },
					});
				if (access === "denied") return new Response(null, { status: 403 });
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
			const response = await upgrade(
				{
					...env,
					DESCOPE_PROJECT_ID: access === "unverified" ? undefined : "project",
				},
				`work/${scope.workItemId}`,
				descriptor.docKey,
				{
					Authorization: "Bearer session",
					"X-Tedix-Repository-Candidate-Access": "forged",
					"X-Tedix-Collab-Access": "forged",
				},
			);
			if (access === "allowed") {
				expect(new URL(env.seen[0]!.url).pathname).toMatch(
					/workItems\/readRepositoryCandidate$/,
				);
				await expect(response.text()).resolves.toBe("room-upgrade");
				expect(env.roomNames).toEqual([descriptor.roomName]);
				const headers = env.roomRequests[0]!.headers;
				expect(headers.get("X-Tedix-Collab-Access")).toBeNull();
				expect(headers.get("Authorization")).toBeNull();
				expect(
					JSON.parse(headers.get("X-Tedix-Repository-Candidate-Access")!),
				).toEqual({ descriptor, userId: "owner" });
			} else {
				expect(response.status).toBe(403);
				expect(env.roomRequests).toHaveLength(0);
			}
		},
	);

	it.each(["build", "use", "stale", "unverified"])(
		"checks proposal builder access and pinned base before opening a %s code room",
		async (access) => {
			mockSession("builder", "guest-org");
			const proposalId = "55555555-5555-4555-8555-555555555555";
			const baseRevisionId = "66666666-6666-4666-8666-666666666666";
			const env = collabEnv(() =>
				Response.json({
					json: {
						role: access === "use" ? "use" : "build",
						revisionId: access === "stale" ? "other-base" : baseRevisionId,
					},
				}),
			);
			const key = `app-draft:${gadgetId}:${proposalId}:${baseRevisionId}`;
			const response = await upgrade(
				{
					...env,
					DESCOPE_PROJECT_ID: access === "unverified" ? undefined : "project",
				},
				"ws-1",
				key,
			);
			if (access === "build") {
				expect(new URL(env.seen[0]!.url).pathname).toMatch(
					/osAppRuntime\/draft$/,
				);
				await expect(response.text()).resolves.toBe("room-upgrade");
				expect(env.roomNames).toEqual([`acme:ws-1:${key}`]);
				expect(
					JSON.parse(
						env.roomRequests[0]!.headers.get("X-Tedix-Collab-Access")!,
					),
				).toMatchObject({
					workspaceId: "ws-1",
					userId: "builder",
					role: "build",
					appDraft: { gadgetId, proposalId, baseRevisionId },
				});
			} else {
				expect(response.status).toBe(403);
				expect(env.roomRequests).toHaveLength(0);
			}
		},
	);

	it.each(["build", null])(
		"opens the exact task roster only with a task edit grant (%s)",
		async (role) => {
			mockSession("colleague", "T-host-org");
			const env = collabEnv(() =>
				Response.json({
					roles: { colleague: role },
					names: { colleague: "Jo Reed" },
				}),
			);
			const response = await handleOsRequest(
				new Request(`${TENANT_ORIGIN}/collab/work/${gadgetId}/task%3Adetails`, {
					headers: {
						Upgrade: "websocket",
						Authorization: "Bearer session",
						"X-Tedix-Collab-Access": '{"userId":"owner"}',
					},
				}),
				{ ...env, DESCOPE_PROJECT_ID: "project" },
				async () => ({
					provisioned: true,
					descopeTenantId: "T-host-org",
					organizationId: "org-1",
				}),
			);
			const task = { organizationId: "org-1", workItemId: gadgetId };
			expect(await env.seen[0]!.json()).toEqual({
				task,
				userIds: ["colleague"],
				includeNames: true,
			});
			if (!role) {
				expect(response.status).toBe(403);
				expect(env.roomRequests).toHaveLength(0);
				return;
			}
			await expect(response.text()).resolves.toBe("room-upgrade");
			expect(env.roomNames).toEqual([
				JSON.stringify(["task", "org-1", gadgetId]),
			]);
			const headers = env.roomRequests[0]!.headers;
			expect(headers.get("Authorization")).toBeNull();
			expect(JSON.parse(headers.get("X-Tedix-Collab-Access")!)).toMatchObject({
				task,
				userId: "colleague",
			});
			expect(JSON.parse(headers.get("X-Tedix-Collab-Presence")!)).toMatchObject(
				{
					displayName: "Jo Reed",
					verified: true,
				},
			);
		},
	);

	it("admits a use guest to the workspace roster with only allowlisted identity fields", async () => {
		mockSession("guest-user", "guest-org");
		const env = collabEnv(() =>
			Response.json({
				json: { workspaceId: "ws-1", displayName: "Guest User", role: "use" },
			}),
		);
		const response = await upgrade(
			{ ...env, DESCOPE_PROJECT_ID: "project" },
			"ws-1",
			workspaceKey,
		);
		await expect(response.text()).resolves.toBe("room-upgrade");
		expect(new URL(env.seen[0]!.url).pathname).toMatch(
			/osCollaborators\/presence$/,
		);
		expect(env.roomNames).toEqual(["acme:ws-1:workspace:ws-1"]);
		const headers = env.roomRequests[0]!.headers;
		expect(JSON.parse(headers.get("X-Tedix-Collab-Access")!)).toEqual({
			workspaceId: "ws-1",
			userId: "guest-user",
			role: "use",
		});
		const projected = JSON.parse(headers.get("X-Tedix-Collab-Presence")!);
		expect(projected).toMatchObject({
			displayName: "Guest User",
			kind: "human",
			role: "use",
			verified: true,
		});
		expect(JSON.stringify(projected)).not.toContain("guest-user");
		expect(headers.get("Authorization")).toBeNull();
	});

	it.each([503, 403])(
		"preserves workspace authorization failure %s without opening a room",
		async (status) => {
			const env = collabEnv(() => new Response(null, { status }));
			const response = await upgrade(
				{ ...env, DESCOPE_PROJECT_ID: "project" },
				"ws-1",
				workspaceKey,
			);
			expect(response.status).toBe(status);
			expect(env.roomRequests).toHaveLength(0);
		},
	);
});

describe("organization custom hostname routing", () => {
	it("asserts the custom host's tenant and rejects the next request after unmapping", async () => {
		let active = true;
		const env = recordingApi((request) => {
			if (new URL(request.url).pathname.endsWith("/osTenant/resolveHostname"))
				return Response.json({
					json: {
						provisioned: active,
						slug: active ? "alpha" : null,
						organizationId: active ? "org-alpha" : null,
						descopeTenantId: active ? "T-host-org" : null,
					},
				});
			return Response.json({});
		});
		const request = () =>
			new Request(`${CUSTOM_ORIGIN}/api/os-shared/redeem`, {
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
		const proxied = env.seen[1]!;
		expect(proxied.headers.get("X-Tedix-Tenant-Id")).toBe("T-host-org");
		expect(proxied.headers.has("Authorization")).toBe(false);
		active = false;
		const refused = await handleOsRequest(request(), env);
		expect(refused.status).toBe(404);
	});
	it("fails closed when custom-host resolution is unavailable", async () => {
		const env = recordingApi(() => new Response(null, { status: 503 }));
		const response = await handleOsRequest(
			new Request(`${CUSTOM_ORIGIN}/guest`),
			env,
		);
		expect(response.status).toBe(503);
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
				...assetsReturning(),
				API_SERVICE: { fetch: apiFetch },
				OS_SESSION_BROKER: { createIntent, exchangeCode },
			};
			const start = await handleOsRequest(
				new Request(
					`${CUSTOM_ORIGIN}/auth/session-broker/start?redirect_to=%2Fs%2Fpermanent-link`,
					{ headers: { "Sec-Fetch-Site": "same-origin" } },
				),
				env,
			);
			expect(start.status).toBe(302);
			expect(createIntent).toHaveBeenCalledWith(
				expect.objectContaining({
					customHost: { organizationId: "org-acme", tenantId: "T-acme" },
				}),
			);
			if (transferred) organizationId = "org-other";
			const callback = await handleOsRequest(
				new Request(
					`${CUSTOM_ORIGIN}/auth/session-broker/callback?intent=${intentId}&code=${"c".repeat(43)}`,
					{
						headers: {
							Cookie: start.headers.getSetCookie()[0]!.split(";")[0]!,
						},
					},
				),
				env,
			);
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
		const fetch = vi.fn();
		const env = {
			ASSETS: { fetch },
			API_SERVICE: { fetch },
			GIT_SHA: "b".repeat(40),
			RELEASE_REPOSITORY: "fictional/product",
			SHIP_RUN_ID: "23456",
		};
		for (const origin of [LAUNCHER_ORIGIN, TENANT_ORIGIN, CUSTOM_ORIGIN]) {
			const response = await handleOsRequest(
				new Request(`${origin}/release-manifest.json?surface=caller`, {
					headers: { "X-Ship-Run-Id": "999" },
				}),
				env,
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
		expect(fetch).not.toHaveBeenCalled();
	});

	it("fails closed on missing metadata or non-GET with no asset fallback", async () => {
		const fetch = vi.fn();
		const env = { ASSETS: { fetch }, API_SERVICE: { fetch } };
		for (const [method, status] of [
			["GET", 503],
			["POST", 405],
		] as const) {
			const response = await handleOsRequest(
				new Request(`${CUSTOM_ORIGIN}/release-manifest.json`, { method }),
				env,
			);
			expect(response.status).toBe(status);
			expect(response.headers.get("Cache-Control")).toBe("private, no-store");
		}
		expect(fetch).not.toHaveBeenCalled();
	});
});
