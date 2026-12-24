import { beforeEach, expect, it, vi } from "vite-plus/test";
import {
	listMemberInferenceModels,
	memberInferenceMetadata,
	withAuthorizedMemberInference,
} from "./member-inference";

const mocks = vi.hoisted(() => ({
	validateToken: vi.fn(),
	resourceScopes: vi.fn(),
	grant: vi.fn(),
	project: vi.fn(),
}));
vi.mock("@tedix/auth/jwt", () => ({ validateToken: mocks.validateToken }));
vi.mock("@tedix/db/core-store/scope", () => ({
	coreDb: () => ({}),
	isD1CoreStore: () => false,
}));
vi.mock("@tedix/db/queries/mcp-consent/verification", () => ({
	getMcpConsentResource: async () => ({
		metadata: { mcpConfig: { descopeResourceId: "resource" } },
	}),
}));
vi.mock("@tedix/db/queries/runner-policy", () => ({
	getOrganizationRunnerPolicy: async () => undefined,
}));
vi.mock("../lib/human-mcp-grant-verify", () => ({
	verifyHumanMcpGrant: mocks.grant,
}));
vi.mock("../lib/mcp-grant", () => ({
	registeredResourceScopes: mocks.resourceScopes,
}));
vi.mock("../services/model-catalog-projection", () => ({
	buildModelCatalogProjection: mocks.project,
}));

const origin = "https://api.example.test";
const claims = {
	token_type: "access_token",
	sub: "member",
	azp: "client",
	dci: "consent",
	aud: `${origin}/v1`,
	scope: "openid inference.invoke",
	tedixSelectedOrganizations: ["tenant-a"],
	tedixConsentRevision: "00000000-0000-4000-8000-000000000001",
};
const request = (target = "tenant-a") =>
	withAuthorizedMemberInference(
		new Request(`${origin}/v1/models`, {
			headers: {
				Authorization: "Bearer member-token",
				"X-Tedix-Organization": target,
			},
		}),
		{ API_URL: origin } as CloudflareEnv,
		listMemberInferenceModels,
	);
beforeEach(() => {
	vi.resetAllMocks();
	mocks.validateToken.mockResolvedValue(claims);
	mocks.grant.mockResolvedValue({
		allowed: true,
		effectiveScopes: ["inference.invoke"],
		organizations: [{ organizationId: "org-a", descopeTenantId: "tenant-a" }],
	});
});

it("directs sign-in only to a registered inference-only resource", async () => {
	const env = {
		API_URL: origin,
		DESCOPE_PROJECT_ID: "project",
	} as CloudflareEnv;
	const challenge = await withAuthorizedMemberInference(
		new Request("https://other.test/v1/models"),
		env,
		listMemberInferenceModels,
	);
	expect(challenge.status).toBe(401);
	expect(challenge.headers.get("www-authenticate")).toContain(
		`resource_metadata="${origin}/.well-known/oauth-protected-resource/v1"`,
	);
	mocks.resourceScopes.mockResolvedValue(
		new Set(["inference.invoke", "connections.execute"]),
	);
	expect((await memberInferenceMetadata(env)).status).toBe(503);
	mocks.resourceScopes.mockResolvedValue(new Set(["inference.invoke"]));
	expect(await (await memberInferenceMetadata(env)).json()).toMatchObject({
		resource: `${origin}/v1`,
		authorization_servers: [
			"https://api.descope.com/v1/apps/agentic/project/resource",
		],
		scopes_supported: ["inference.invoke"],
	});
});

it("does not read another tenant's catalog or accept a tool token", async () => {
	expect((await request("tenant-b")).status).toBe(403);
	mocks.validateToken.mockResolvedValue({
		...claims,
		aud: "https://connect.example.test/mcp",
	});
	expect((await request()).status).toBe(401);
	mocks.validateToken.mockResolvedValue({
		...claims,
		scope: "inference.invoke connections.execute",
	});
	expect((await request()).status).toBe(403);
	expect(mocks.project).not.toHaveBeenCalled();
});

it("returns only selectable model ids after checking the member's live grant", async () => {
	const model = {
		provider: "azure-openai",
		ref: "azure-openai/example",
		selectable: true,
		governance: { routingMode: "fixed" },
	};
	mocks.project.mockResolvedValue({
		models: [
			model,
			{ ...model, ref: "azure-openai/hidden", selectable: false },
		],
	});
	const response = await request();
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toContain("no-store");
	expect(await response.json()).toEqual({
		object: "list",
		data: [
			{ object: "model", id: model.ref, owned_by: model.provider, created: 0 },
		],
	});
	expect(mocks.project).toHaveBeenCalledWith(
		expect.objectContaining({ organizationId: "org-a", includeDenied: false }),
	);
	mocks.grant.mockResolvedValue({ allowed: false, reason: "consent_obsolete" });
	expect((await request()).status).toBe(403);
	expect(mocks.project).toHaveBeenCalledTimes(1);
});
