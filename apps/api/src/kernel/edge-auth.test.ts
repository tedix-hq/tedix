import "@tedix/db/test/register-mocked-d1-client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	authenticateKernelEdge,
	authenticateKernelSessionJwt,
	extractKernelEdgeToken,
} from "./edge-auth";
import { mintKernelWsToken, signKernelWsTokenPayload } from "./ws-token";
const mocks = vi.hoisted(() => ({
	validate: vi.fn(),
	user: vi.fn(),
	tenant: vi.fn(),
	org: vi.fn(),
	member: vi.fn(),
}));
vi.mock("@tedix/auth/jwt", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/auth/jwt")>()),
	validateToken: mocks.validate,
	isUserToken: mocks.user,
}));
vi.mock("@tedix/auth/types", () => ({ getTenantId: mocks.tenant }));
vi.mock("@tedix/db/client", () => ({ createDbClient: () => ({}) }));
vi.mock("@tedix/db/queries/organizations/records", () => ({
	getOrganizationByDescopeId: mocks.org,
}));
vi.mock("@tedix/db/queries/member-reads", () => ({
	getMemberByUserId: mocks.member,
	getMemberByCanonicalUserId: vi.fn(),
}));
const ORG = "11111111-2222-3333-4444-555555555555";
const KEY = "test-platform-key";
const env = {
	DB: {},
	PLATFORM_SERVICE_TOKEN: KEY,
	DESCOPE_PROJECT_ID: "project",
} as unknown as CloudflareEnv;
const request = (token?: string, organization?: string) =>
	new Request(
		`https://api.tedix.dev/kernel/voice/input${organization ? `?organization=${organization}` : ""}`,
		{ headers: token ? { Authorization: `Bearer ${token}` } : {} },
	);
beforeEach(() => {
	vi.resetAllMocks();
	mocks.validate.mockResolvedValue({ sub: "user" });
	mocks.user.mockReturnValue(true);
	mocks.tenant.mockReturnValue("org_tedix");
	mocks.org.mockResolvedValue({ id: ORG });
	mocks.member.mockResolvedValue({
		id: "membership",
		status: "active",
		kind: "human",
	});
});
async function status(
	result: Awaited<ReturnType<typeof authenticateKernelEdge>>,
) {
	return result.ok ? 200 : result.response.status;
}
describe("kernel token extraction", () => {
	it.each([
		[
			{
				Authorization: "Bearer header",
				"Sec-WebSocket-Protocol": "bearer-protocol",
			},
			"header",
		],
		[{ "Sec-WebSocket-Protocol": "bearer, pair, bearer-prefixed" }, "prefixed"],
		[{ "Sec-WebSocket-Protocol": "bearer, pair" }, "pair"],
		[{ Cookie: "jwt=cookie" }, null],
	])(
		"uses header and protocol precedence without cookie fallback",
		(headers, expected) => {
			expect(
				extractKernelEdgeToken(
					new Request(
						"https://api.tedix.dev/kernel/voice/input?jwt=query&token=query",
						{ headers: headers as Record<string, string> },
					),
				),
			).toBe(expected);
		},
	);
});
describe("session organization authorization", () => {
	it.each([null, { status: "deactivated" }, { status: "invited" }])(
		"refuses a current-tenant JWT with inactive membership: %s",
		async (member) => {
			mocks.member.mockResolvedValueOnce(member);
			expect(
				await status(await authenticateKernelSessionJwt("session", ORG, env)),
			).toBe(403);
		},
	);
	it("requires membership for another canonical organization", async () => {
		mocks.member.mockResolvedValueOnce(null);
		expect(
			await status(
				await authenticateKernelSessionJwt("session", "other-org", env),
			),
		).toBe(403);
		mocks.member.mockResolvedValue({
			id: "membership",
			status: "active",
			kind: "human",
		});
		expect(
			await authenticateKernelSessionJwt("session", "other-org", env),
		).toMatchObject({ ok: true, identity: { organizationId: "other-org" } });
		expect(mocks.member).toHaveBeenLastCalledWith({}, "other-org", "user");
	});
	it("returns a retryable 503 when claim lookup fails without an organization query", async () => {
		mocks.org.mockRejectedValueOnce(new Error("unavailable"));
		const result = await authenticateKernelEdge(request("session"), env);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.response.status).toBe(503);
		expect(await result.response.json()).toEqual({
			error: "Service Unavailable",
			message: "Organization lookup unavailable; retry.",
		});
	});
	it("rejects invalid, non-user, subjectless and MCP OAuth JWTs", async () => {
		mocks.validate.mockRejectedValueOnce(new Error("invalid"));
		expect(
			await status(await authenticateKernelSessionJwt("bad", null, env)),
		).toBe(401);
		mocks.user.mockReturnValueOnce(false);
		expect(
			await status(await authenticateKernelSessionJwt("machine", null, env)),
		).toBe(401);
		mocks.validate.mockResolvedValueOnce({ sub: "" });
		expect(
			await status(await authenticateKernelSessionJwt("empty", null, env)),
		).toBe(401);
		mocks.validate.mockResolvedValueOnce({
			sub: "U123",
			iss: "https://api.descope.com/v1/apps/agentic/project/connect",
			azp: "https://client.example/oauth-client.json",
		});
		expect(
			await status(await authenticateKernelSessionJwt("mcp-oauth", null, env)),
		).toBe(401);
	});
});
describe("scoped voice tokens", () => {
	it("refuses a scoped token minted before suspension without falling back to JWT", async () => {
		const { token } = await mintKernelWsToken({
			organizationId: ORG,
			descopeUserId: "user",
			platformServiceToken: KEY,
		});
		mocks.member.mockResolvedValueOnce({
			status: "deactivated",
			kind: "browser_agent",
		});
		expect(
			await status(await authenticateKernelEdge(request(token), env)),
		).toBe(403);
		expect(mocks.validate).not.toHaveBeenCalled();
	});
	it("rejects a different org and failed alias lookup without JWT fallback", async () => {
		const { token } = await mintKernelWsToken({
			organizationId: ORG,
			descopeUserId: "user",
			platformServiceToken: KEY,
		});
		mocks.org.mockResolvedValueOnce({ id: "other" });
		expect(
			await status(await authenticateKernelEdge(request(token, "other"), env)),
		).toBe(403);
		mocks.org.mockRejectedValueOnce(new Error("unavailable"));
		expect(
			await status(await authenticateKernelEdge(request(token, "other"), env)),
		).toBe(403);
		expect(mocks.validate).not.toHaveBeenCalled();
	});
	it.each(["expired", "signature", "scope"])(
		"rejects %s tokens when user JWT validation also fails",
		async (kind) => {
			const now = Date.now();
			const token = await signKernelWsTokenPayload(
				{
					scope: kind === "scope" ? "wrong" : "kernel:ws",
					organizationId: ORG,
					descopeUserId: "user",
					v: 1,
					exp: Math.floor(now / 1000) + (kind === "expired" ? -1 : 60),
				},
				kind === "signature" ? "other-key" : KEY,
			);
			mocks.validate.mockRejectedValueOnce(new Error("invalid session"));
			expect(
				await status(await authenticateKernelEdge(request(token), env)),
			).toBe(401);
			expect(mocks.validate).toHaveBeenCalledWith(token, expect.anything());
		},
	);
});
