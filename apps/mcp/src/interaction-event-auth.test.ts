import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	validateAuth: vi.fn(),
	resolveHumanMcpSelection: vi.fn(),
	resolveMcpExpectedAudience: vi.fn(),
	resolveAppFromHostname: vi.fn(),
	extractAppFromHostname: vi.fn(),
	getInternalApiClient: vi.fn(),
	getInteraction: vi.fn(),
}));
vi.mock("./auth-helpers", () => ({
	validateAuth: mocks.validateAuth,
}));
vi.mock("./human-mcp-grant", () => ({
	resolveHumanMcpSelection: mocks.resolveHumanMcpSelection,
}));
vi.mock("./m2m-token-audience", () => ({
	resolveMcpExpectedAudience: mocks.resolveMcpExpectedAudience,
}));
vi.mock("./cors-origins", () => ({ buildCorsOrigins: () => [] }));
vi.mock("./resolution", () => ({
	resolveAppFromHostname: mocks.resolveAppFromHostname,
}));
vi.mock("./hostname", () => ({
	extractAppFromHostname: mocks.extractAppFromHostname,
}));
vi.mock("@tedix/api-client/internal", () => ({
	getInternalApiClient: mocks.getInternalApiClient,
}));

import {
	authorizeEventCaller,
	authorizeInteractionEvent,
	EventAccessDeniedError,
} from "./interaction-event-auth";
import { INTERACTION_REPLY_EVENT } from "./interaction-event-definition";
import { maybeHandleInteractionEvents } from "./mcp-events-routes";
import type { ResolvedApp } from "./resolution-types";
import { McpSubscriptionDurableObject } from "./subscription-durable-object";

const ORGANIZATION_ID = "00000000-0000-4000-8000-000000000001";
const REQUEST_ID = "00000000-0000-4000-8000-000000000002";
const otherOrg = "00000000-0000-4000-8000-000000000003";
const credential = {
	authorization: "Bearer original-human-credential",
	mcpUrl: "https://connect.tedix.test/mcp",
	organizationId: ORGANIZATION_ID,
	requestId: REQUEST_ID,
};
const env = { ENVIRONMENT: "test" } as CloudflareEnv;
const expires = Math.floor(Date.now() / 1000) + 3600;
function auth() {
	return {
		type: "oauth",
		scopes: ["mcp:messaging.read"],
		payload: { sub: "human-subject", exp: expires },
	};
}
function selected(organizationId = ORGANIZATION_ID) {
	return {
		organizations: [
			{
				organizationId,
				descopeTenantId: "tenant-selected",
				gatewaySlug: "selected-unified",
			},
		],
	};
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.extractAppFromHostname.mockReturnValue({
		type: "custom",
		customDomain: "connect.tedix.test",
	});
	mocks.resolveAppFromHostname.mockResolvedValue({
		app: { organizationId: otherOrg },
		metadata: {
			mcpConfig: {
				interactionEvents: true,
				descopeResourceId: "resource-test",
				multiOrgConsent: true,
			},
		},
	});
	mocks.resolveMcpExpectedAudience.mockReturnValue(credential.mcpUrl);
	mocks.validateAuth.mockResolvedValue(auth());
	mocks.resolveHumanMcpSelection.mockResolvedValue({
		ok: true,
		selection: selected(),
	});
	mocks.getInternalApiClient.mockReturnValue({
		workInteractions: { get: mocks.getInteraction },
	});
	mocks.getInteraction.mockResolvedValue({
		request: { orgId: ORGANIZATION_ID, id: REQUEST_ID },
	});
});

describe("Interaction event live authorization", () => {
	it("fails closed when the current grant is revoked after a successful read", async () => {
		await authorizeInteractionEvent(env, credential);
		mocks.resolveHumanMcpSelection.mockResolvedValue({
			ok: false,
			unavailable: false,
			reason: "membership_missing",
		});
		await expect(
			authorizeInteractionEvent(env, credential),
		).rejects.toBeInstanceOf(EventAccessDeniedError);
		// An unreachable check also refuses, but is not reported as revoked.
		mocks.resolveHumanMcpSelection.mockResolvedValue({
			ok: false,
			unavailable: true,
			reason: "provider_unavailable",
		});
		const unavailable = await authorizeInteractionEvent(env, credential).catch(
			(error: unknown) => error,
		);
		expect(unavailable).toBeInstanceOf(Error);
		expect(unavailable).not.toBeInstanceOf(EventAccessDeniedError);
		expect(mocks.getInteraction).toHaveBeenCalledTimes(1);
	});

	it("rejects organizations outside the live selection", async () => {
		mocks.resolveHumanMcpSelection.mockResolvedValue({
			ok: true,
			selection: selected(otherOrg),
		});
		await expect(authorizeInteractionEvent(env, credential)).rejects.toThrow();
		expect(mocks.getInteraction).not.toHaveBeenCalled();
	});
});

describe("Org-scoped poll event authorization", () => {
	const caller = {
		authorization: credential.authorization,
		mcpUrl: credential.mcpUrl,
		organizationId: ORGANIZATION_ID,
	};
	const workScopes = ["mcp:work.read", "mcp:work.write", "mcp:work.admin"];

	it("requires one of the scopes that gate the matching tools", async () => {
		await expect(authorizeEventCaller(env, caller, workScopes)).rejects.toThrow(
			"Event read consent required",
		);
		expect(mocks.resolveHumanMcpSelection).not.toHaveBeenCalled();
		mocks.validateAuth.mockResolvedValue({
			...auth(),
			scopes: ["mcp:work.read"],
		});
		await expect(
			authorizeEventCaller(env, caller, workScopes),
		).resolves.toMatchObject({ organizationId: ORGANIZATION_ID });
	});
});

it("injects retryable event authorization failures only for opted-in test organization requests", async () => {
	mocks.validateAuth.mockResolvedValue({
		...auth(),
		scopes: ["mcp:work.read", "mcp:messaging.read"],
	});
	mocks.resolveHumanMcpSelection.mockResolvedValue({
		ok: true,
		selection: {
			organizations: [
				...selected().organizations,
				...selected(otherOrg).organizations,
			],
		},
	});
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const call = async (
			method: string,
			{
				configured = true,
				optedIn = true,
				organizations = [ORGANIZATION_ID],
			} = {},
		) => {
			const storage = { get: async () => undefined, delete: async () => true };
			const attemptEnv = {
				...env,
				...(configured && {
					MCP_EVENT_AUTHORIZER_TEST_ORG_ID: ORGANIZATION_ID,
				}),
				MCP_SUBSCRIPTIONS: {
					getByName: () => ({
						fetch: (url: string, init: RequestInit) =>
							method === "events/stream"
								? Response.json({ opened: true })
								: object.fetch(new Request(url, init)),
					}),
				},
			} as unknown as CloudflareEnv;
			const object = new McpSubscriptionDurableObject(
				{ storage } as unknown as DurableObjectState,
				attemptEnv,
			);
			const response = await maybeHandleInteractionEvents(
				new Request(credential.mcpUrl, {
					method: "POST",
					headers: {
						Authorization: credential.authorization,
						"Content-Type": "application/json",
						"MCP-Protocol-Version": "2026-07-28",
						"Mcp-Method": method,
						...(optedIn && { "X-Tedix-Event-Authorizer-Test": "timeout" }),
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 42,
						method,
						params: {
							_meta: {
								"io.modelcontextprotocol/protocolVersion": "2026-07-28",
								"io.modelcontextprotocol/clientCapabilities": {},
							},
							...(method === "events/stream"
								? {
										subscriptions: organizations.map((organization_id) => ({
											name: "work.item.created",
											arguments: { organization_id },
										})),
									}
								: {
										name: INTERACTION_REPLY_EVENT,
										arguments: {
											organization_id: organizations[0],
											request_id: REQUEST_ID,
										},
										delivery: {
											mode: "webhook",
											url: "https://callback.example/events",
											secret: `whsec_${btoa("x".repeat(32))}`,
										},
									}),
						},
					}),
				}),
				attemptEnv,
				true,
				true,
				{ app: { id: "app" } } as ResolvedApp,
			);
			return { status: response!.status, body: await response!.json() };
		};
		for (const method of [
			"events/stream",
			"events/subscribe",
			"events/unsubscribe",
		]) {
			expect(await call(method)).toMatchObject({
				status: 500,
				body: {
					id: 42,
					error: {
						code: -32603,
						data: { retryable: true, retryAfterMs: 5000 },
					},
				},
			});
			mocks.validateAuth.mockResolvedValueOnce(
				new Response(null, { status: 401 }),
			);
			const refusal = await call(method);
			expect(refusal).toMatchObject({
				status: 400,
				body: { id: 42, error: { code: -32024 } },
			});
			expect(refusal.body).not.toHaveProperty("error.data");
		}
		expect(await call("events/stream", { configured: false })).toMatchObject({
			body: { opened: true },
		});
		expect(await call("events/stream", { optedIn: false })).toMatchObject({
			body: { opened: true },
		});
		for (const organizations of [[otherOrg], [ORGANIZATION_ID, otherOrg]]) {
			expect(await call("events/stream", { organizations })).toMatchObject({
				body: { opened: true },
			});
		}
		mocks.getInteraction.mockResolvedValue({
			request: { orgId: otherOrg, id: REQUEST_ID },
		});
		expect(
			await call("events/unsubscribe", { organizations: [otherOrg] }),
		).toMatchObject({
			body: { result: { resultType: "complete" } },
		});
	} finally {
		warn.mockRestore();
	}
});
