// @vitest-environment node
import { describe, expect, it } from "vite-plus/test";
import { handleOsRequest, type OsRouterEnv } from "./worker";
import type { TenantResolver } from "./os-worker-tenant-resolution";

const workspaceId = "11111111-1111-4111-8111-111111111111";
const organizationId = "22222222-2222-4222-8222-222222222222";

function chatEnv(role = "build", presenceWorkspaceId = workspaceId) {
	const apiRequests: Request[] = [];
	const objectRequests: Request[] = [];
	const objectNames: string[] = [];
	const euObjects = {
		idFromName: (name: string) => name,
		get: (name: unknown) => ({
			fetch: async (request: Request) => {
				objectNames.push(String(name));
				objectRequests.push(request);
				return new Response("object-upgrade");
			},
		}),
	};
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
		WORKSPACE: {
			idFromName: () => {
				throw new Error("Addressed an object outside its jurisdiction");
			},
			get: euObjects.get,
			jurisdiction: (value: string) => {
				expect(value).toBe("eu");
				return euObjects;
			},
		} as OsRouterEnv["WORKSPACE"],
		WORKSPACE_JURISDICTION: "eu",
	};
	return { env, apiRequests, objectNames, objectRequests };
}

function chatRequest(query = "after=7") {
	return new Request(
		`https://acme.os.tedix.dev/workspace/${workspaceId}/chat?${query}`,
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
	it("forwards only same-origin chat actions with the verified OIDC identity", async () => {
		const { env, apiRequests, objectRequests } = chatEnv();
		const origin = "https://acme.os.tedix.dev";
		const action = { type: "pin", conversationId: "chat-1", pinned: true };
		const request = (source: string) =>
			new Request(`${origin}/workspace/${workspaceId}/chat`, {
				method: "POST",
				headers: {
					Authorization: "Bearer fictional-session",
					"Content-Type": "application/json",
					Origin: source,
					"X-Workspace-Actor-Id": "spoofed-user",
				},
				body: JSON.stringify(action),
			});
		const resolve: TenantResolver = async () => ({
			provisioned: true,
			identityProvider: "oidc",
			organizationId,
			descopeTenantId: "auth-tenant-acme",
		});
		expect(
			(await handleOsRequest(request("https://elsewhere.test"), env, resolve))
				.status,
		).toBe(403);
		expect(objectRequests).toHaveLength(0);

		await handleOsRequest(request(origin), env, resolve);
		expect(apiRequests.at(-1)?.headers.get("X-Tedix-Tenant-Id")).toBe(
			organizationId,
		);
		expect(objectRequests).toHaveLength(1);
		const forwarded = objectRequests[0]!;
		expect(forwarded.headers.get("X-Workspace-Org")).toBe(organizationId);
		expect(forwarded.method).toBe("POST");
		expect(new URL(forwarded.url).pathname).toBe(
			`/workspaces/${workspaceId}/chat-actions`,
		);
		expect(forwarded.headers.get("X-Workspace-Actor-Id")).toBe(
			"fictional-member",
		);
		expect(forwarded.headers.has("Authorization")).toBe(false);
		expect(await forwarded.json()).toEqual(action);
	});

	it("authenticates with the Descope tenant and subscribes under the canonical organization", async () => {
		const { env, apiRequests, objectNames, objectRequests } = chatEnv();
		const response = await handleOsRequest(chatRequest(), env, async () => ({
			provisioned: true,
			organizationId,
			descopeTenantId: "auth-tenant-acme",
		}));
		await expect(response.text()).resolves.toBe("object-upgrade");
		expect(apiRequests[0]?.headers.get("X-Tedix-Tenant-Id")).toBe(
			"auth-tenant-acme",
		);
		expect(objectNames).toEqual([`${organizationId}:${workspaceId}`]);
		const forwarded = objectRequests[0]!;
		expect(forwarded.headers.get("X-Workspace-Org")).toBe(organizationId);
		expect(forwarded.headers.get("X-Workspace-Id")).toBe(workspaceId);
		expect(forwarded.headers.get("X-Workspace-Actor-Id")).toBe(
			"fictional-member",
		);
		expect(forwarded.headers.get("X-Tedix-Workspace-Role")).toBe("build");
		expect(forwarded.headers.has("Authorization")).toBe(false);
		expect(new URL(forwarded.url).searchParams.get("after")).toBe("7");
	});

	it("passes on the chat a page opens, and nothing that is not a chat id", async () => {
		const { env, objectRequests } = chatEnv();
		for (const query of [
			"conversation=chat-1",
			"conversation=",
			"conversation=a%26after%3D0",
		])
			await handleOsRequest(chatRequest(query), env, async () => ({
				provisioned: true,
				organizationId,
				descopeTenantId: "auth-tenant-acme",
			}));
		expect(objectRequests.map(({ url }) => new URL(url).search)).toEqual([
			"?conversation=chat-1",
			"?conversation=",
			"",
		]);
	});

	it("refuses a missing canonical organization instead of addressing an auth-tenant object", async () => {
		const { env, objectRequests } = chatEnv();
		const response = await handleOsRequest(chatRequest(), env, async () => ({
			provisioned: true,
			descopeTenantId: "auth-tenant-acme",
		}));
		expect(response.status).toBe(503);
		expect(objectRequests).toHaveLength(0);
	});

	it("refuses to connect when the jurisdiction of the objects is not set", async () => {
		const { env, objectRequests } = chatEnv();
		const response = await handleOsRequest(
			chatRequest(),
			{ ...env, WORKSPACE_JURISDICTION: undefined },
			async () => ({
				provisioned: true,
				organizationId,
				descopeTenantId: "auth-tenant-acme",
			}),
		);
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
});
