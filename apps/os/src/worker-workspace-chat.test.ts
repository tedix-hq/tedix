// @vitest-environment node
import {
	LOCAL_DEMO_ORGANIZATION_ID,
	LOCAL_DEMO_PROJECT_ID,
} from "@tedix/auth/local-demo";
import { describe, expect, it } from "vite-plus/test";
import {
	handleOsRequest,
	type OsRouterEnv,
	type TenantResolver,
} from "./worker";

const workspaceId = "11111111-1111-4111-8111-111111111111";
const organizationId = "22222222-2222-4222-8222-222222222222";

function chatEnv(role = "build", presenceWorkspaceId = workspaceId) {
	const apiRequests: Request[] = [];
	const objectRequests: Request[] = [];
	const env: OsRouterEnv = {
		ASSETS: { fetch: async () => new Response("shell") },
		API_SERVICE: {
			fetch: async (request) => {
				apiRequests.push(request);
				return Response.json({
					json: {
						workspaceId: presenceWorkspaceId,
						userId: "fictional-member",
						displayName: "Mira",
						role,
					},
				});
			},
		},
		WORKSPACE_RUNTIME: {
			fetch: async (request) => {
				objectRequests.push(request);
				return new Response("object-upgrade");
			},
		},
	};
	return { env, apiRequests, objectRequests };
}

function chatRequest() {
	return new Request(
		`https://acme.os.tedix.dev/workspace/${workspaceId}/chat?after=7`,
		{
			headers: {
				Upgrade: "websocket",
				Authorization: "Bearer fictional-session",
				"X-Workspace-Org": "spoofed-org",
				"X-Workspace-Actor-Id": "spoofed-user",
			},
		},
	);
}

describe("workspace chat organization routing", () => {
	it("forwards same-origin chat actions with the verified workspace identity", async () => {
		const { env, objectRequests } = chatEnv();
		const origin = "https://acme.os.tedix.dev";
		const request = (source: string) =>
			new Request(`${origin}/workspace/${workspaceId}/chat`, {
				method: "POST",
				headers: {
					Authorization: "Bearer fictional-session",
					"Content-Type": "application/json",
					Origin: source,
					"X-Workspace-Actor-Id": "spoofed-user",
				},
				body: JSON.stringify({
					type: "pin",
					conversationId: "chat-1",
					pinned: true,
				}),
			});
		const resolve: TenantResolver = async () => ({
			provisioned: true,
			organizationId,
			descopeTenantId: "auth-tenant-acme",
		});
		expect(
			(await handleOsRequest(request("https://elsewhere.test"), env, resolve))
				.status,
		).toBe(403);
		expect(objectRequests).toHaveLength(0);

		await handleOsRequest(request(origin), env, resolve);
		expect(objectRequests).toHaveLength(1);
		const forwarded = objectRequests[0]!;
		expect(forwarded.method).toBe("POST");
		expect(new URL(forwarded.url).pathname).toBe(
			`/workspaces/${workspaceId}/chat-actions`,
		);
		expect(forwarded.headers.get("X-Workspace-Actor-Id")).toBe(
			"fictional-member",
		);
		expect(forwarded.headers.has("Authorization")).toBe(false);
		expect(await forwarded.json()).toEqual({
			type: "pin",
			conversationId: "chat-1",
			pinned: true,
		});
	});

	it.each(["descope", "oidc"] as const)(
		"routes %s chat by canonical organization while keeping the authentication tenant",
		async (provider) => {
			const { env, apiRequests, objectRequests } = chatEnv();
			const resolver: TenantResolver = async () => ({
				provisioned: true,
				organizationId,
				descopeTenantId: "auth-tenant-acme",
				...(provider === "oidc" ? { identityProvider: "oidc" as const } : {}),
			});
			const response = await handleOsRequest(chatRequest(), env, resolver);
			await expect(response.text()).resolves.toBe("object-upgrade");
			expect(apiRequests[0]?.headers.get("X-Tedix-Tenant-Id")).toBe(
				provider === "oidc" ? organizationId : "auth-tenant-acme",
			);
			expect(objectRequests).toHaveLength(1);
			const forwarded = objectRequests[0]!;
			expect(forwarded.headers.get("X-Workspace-Org")).toBe(organizationId);
			expect(forwarded.headers.get("X-Workspace-Id")).toBe(workspaceId);
			expect(forwarded.headers.get("X-Workspace-Actor-Id")).toBe(
				"fictional-member",
			);
			expect(forwarded.headers.get("X-Tedix-Workspace-Role")).toBe("build");
			expect(forwarded.headers.has("Authorization")).toBe(false);
			expect(new URL(forwarded.url).searchParams.get("after")).toBe("7");
		},
	);

	it("refuses a missing canonical organization instead of addressing an auth-tenant object", async () => {
		const { env, objectRequests } = chatEnv();
		const response = await handleOsRequest(chatRequest(), env, async () => ({
			provisioned: true,
			descopeTenantId: "auth-tenant-acme",
		}));
		expect(response.status).toBe(503);
		expect(objectRequests).toHaveLength(0);
	});

	it.each([
		["use", workspaceId],
		["build", "33333333-3333-4333-8333-333333333333"],
	])(
		"refuses role %s or mismatched workspace %s",
		async (role, presenceWorkspaceId) => {
			const { env, objectRequests } = chatEnv(role, presenceWorkspaceId);
			const response = await handleOsRequest(chatRequest(), env, async () => ({
				provisioned: true,
				organizationId,
				descopeTenantId: "auth-tenant-acme",
			}));
			expect(response.status).toBe(403);
			expect(objectRequests).toHaveLength(0);
		},
	);

	it.each([
		[503, 503, "Tedix is busy"],
		[403, 403, "You do not have access"],
	])(
		"keeps a failed presence read (%i) distinct from an access denial",
		async (apiStatus, expectedStatus, message) => {
			const { env, objectRequests } = chatEnv();
			const response = await handleOsRequest(
				chatRequest(),
				{
					...env,
					API_SERVICE: {
						fetch: async () => new Response(null, { status: apiStatus }),
					},
				},
				async () => ({
					provisioned: true,
					organizationId,
					descopeTenantId: "auth-tenant-acme",
				}),
			);
			expect(response.status).toBe(expectedStatus);
			expect(await response.text()).toContain(message);
			expect(objectRequests).toHaveLength(0);
		},
	);

	it("asks the API about an inspection only when the browser opens one", async () => {
		const { env, apiRequests, objectRequests } = chatEnv("inspect");
		const request = new Request(
			`https://acme.os.tedix.dev/workspace/${workspaceId}/chat?inspect=1`,
			{
				headers: {
					Upgrade: "websocket",
					Authorization: "Bearer fictional-session",
				},
			},
		);
		const response = await handleOsRequest(request, env, async () => ({
			provisioned: true,
			organizationId,
			descopeTenantId: "auth-tenant-acme",
		}));
		await expect(response.text()).resolves.toBe("object-upgrade");
		expect(apiRequests[0]?.headers.get("X-Tedix-Workspace-Inspection")).toBe(
			workspaceId,
		);
		expect(objectRequests[0]?.headers.get("X-Tedix-Workspace-Role")).toBe(
			"inspect",
		);

		const plain = chatEnv();
		await handleOsRequest(chatRequest(), plain.env, async () => ({
			provisioned: true,
			organizationId,
			descopeTenantId: "auth-tenant-acme",
		}));
		expect(
			plain.apiRequests[0]?.headers.has("X-Tedix-Workspace-Inspection"),
		).toBe(false);
	});

	it("addresses the newly onboarded organization on its loopback hostname", async () => {
		const { env, objectRequests } = chatEnv("owner");
		const response = await handleOsRequest(
			new Request(
				`http://local-studio.localhost:3042/workspace/${workspaceId}/chat`,
				{
					headers: { Upgrade: "websocket", "X-Workspace-Org": "spoofed-org" },
				},
			),
			{
				...env,
				TEDIX_LOCAL_DEMO_ENABLED: "true",
				DESCOPE_PROJECT_ID: LOCAL_DEMO_PROJECT_ID,
			},
			async (_env, slug) => {
				expect(slug).toBe("local-studio");
				return { provisioned: true, organizationId };
			},
		);
		await expect(response.text()).resolves.toBe("object-upgrade");
		expect(objectRequests[0]?.headers.get("X-Workspace-Org")).toBe(
			organizationId,
		);
		expect(objectRequests[0]?.headers.get("X-Workspace-Actor-Id")).toBe(
			"fictional-member",
		);
	});

	it("addresses the local demo organization on a loopback local run", async () => {
		const chat = chatEnv("owner");
		const env: OsRouterEnv = {
			...chat.env,
			TEDIX_LOCAL_DEMO_ENABLED: "true",
			DESCOPE_PROJECT_ID: LOCAL_DEMO_PROJECT_ID,
		};
		const { objectRequests } = chat;
		const request = new Request(
			`http://localhost:3042/workspace/${workspaceId}/chat`,
			{ headers: { Upgrade: "websocket" } },
		);
		const response = await handleOsRequest(request, env, async () => ({
			provisioned: false,
		}));
		await expect(response.text()).resolves.toBe("object-upgrade");
		expect(objectRequests[0]?.headers.get("X-Workspace-Org")).toBe(
			LOCAL_DEMO_ORGANIZATION_ID,
		);
	});
});
