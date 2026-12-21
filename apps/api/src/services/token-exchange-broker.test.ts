import { createRouterClient } from "@orpc/server";
import { exchangeToken } from "@tedix/auth/token-exchange";
import { describe, expect, it, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../test/core-postgres";
import type { BaseContext } from "../rpc/context";
import { bindExchangedToken } from "../rpc/forwarded-service-binding";
import { hasRequiredScope } from "../rpc/orpc-authorization";

const ORG = "00000000-0000-4000-8000-0000000000c1";
const TEDI = "00000000-0000-4000-8000-0000000000d1";
const MEMBER = "member-example";

const mocks = vi.hoisted(() => ({
	tedi: vi.fn(),
	member: vi.fn(),
}));
vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediByIdForOrganization: mocks.tedi,
}));
vi.mock("@tedix/db/queries/member-reads", () => ({
	getMemberByUserId: mocks.member,
}));

const {
	brokerInternalExchange,
	tokenExchangeSecret,
	verifyForwardedExchangedToken,
} = await import("./token-exchange-broker");
const { tokenExchangeContractRouter } =
	await import("../rpc/routers/token-exchange");

const env = {
	ENVIRONMENT: "test",
	TOKEN_EXCHANGE_PILOT: "on",
	SECRETS_MASTER_KEY: "fixture-master-key",
} as unknown as CloudflareEnv;

async function setup() {
	const { db, engine } = await migratedCoreFixture();
	mocks.tedi.mockReset().mockResolvedValue({ id: TEDI, retiredAt: null });
	mocks.member.mockReset().mockResolvedValue({ status: "active" });
	const edge = (overrides: Partial<BaseContext> = {}): BaseContext =>
		({
			authType: "service-binding",
			serviceBindingPrincipal: "mcp-edge",
			tediId: TEDI,
			organizationId: ORG,
			descopeUserId: MEMBER,
			tediScopes: ["mcp:tedis.read", "tedis:read", "mcp:work.write"],
			env,
			db,
			headers: new Headers(),
			url: new URL("https://api/rpc/tedis/get"),
			...overrides,
		}) as BaseContext;
	return { db, engine, edge };
}

const forTedisGet = { endpoint: "tedis/get", scopes: ["mcp:tedis.read"] };

function revoker(context: BaseContext, userRole: "admin" | "member") {
	return createRouterClient(tokenExchangeContractRouter, {
		context: {
			...context,
			authType: "user",
			serviceBindingPrincipal: undefined,
			tediId: undefined,
			userRole,
			user: {
				aud: "test",
				exp: 2,
				iat: 1,
				iss: "https://auth.tedix.test",
				permissions: ["settings:manage"],
				roles: [],
				sub: `${userRole}-example`,
			},
		},
	});
}

describe("token exchange broker", () => {
	it("issues a one-call token that keeps the member as subject and nests the tedi and MCP edge", async () => {
		const { edge } = await setup();
		const { claims } = await brokerInternalExchange(edge(), forTedisGet);
		expect(claims).toMatchObject({
			sub: `user:${MEMBER}`,
			organizationId: ORG,
			act: { sub: "service:mcp", act: { sub: `tedi:${TEDI}` } },
			scopes: ["mcp:tedis.read", "tedis:read"],
			audience: "tedix:api",
		});
		expect(claims.expiresAt - claims.issuedAt).toBe(60);
	});

	it.each([
		["the binding is not the MCP edge", { serviceBindingPrincipal: undefined }],
		["the caller is a user", { authType: "user" }],
		["no tedi is forwarded", { tediId: undefined }],
		["the organization is system", { organizationId: "system" }],
		[
			"an external agent forwards it",
			{ externalAgentPrincipalId: "00000000-0000-4000-8000-0000000000e1" },
		],
	] as const)("refuses when %s", async (_label, overrides) => {
		const { edge } = await setup();
		await expect(
			brokerInternalExchange(
				edge(overrides as unknown as Partial<BaseContext>),
				forTedisGet,
			),
		).rejects.toMatchObject({ name: "TokenExchangeRefused" });
	});

	it("refuses a retired tedi, an inactive member, a scope the tedi lacks and itself as target", async () => {
		const { edge } = await setup();
		mocks.tedi.mockResolvedValueOnce({ id: TEDI, retiredAt: "2026-01-01" });
		await expect(brokerInternalExchange(edge(), forTedisGet)).rejects.toThrow(
			"Tedi is not active",
		);
		mocks.member.mockResolvedValueOnce({ status: "suspended" });
		await expect(brokerInternalExchange(edge(), forTedisGet)).rejects.toThrow(
			"Acting member is not active",
		);
		await expect(
			brokerInternalExchange(edge(), {
				endpoint: "tedis/update",
				scopes: ["mcp:tedis.write"],
			}),
		).rejects.toThrow(/Scopes exceed/);
		await expect(
			brokerInternalExchange(edge(), {
				endpoint: "tokenExchange/revoke",
				scopes: ["mcp:tedis.read"],
			}),
		).rejects.toThrow("cannot target itself");
	});
});

describe("forwarded exchanged token", () => {
	it("preserves unexpected verification failures as the cause of service unavailability", async () => {
		const { db, edge } = await setup();
		const { token } = await brokerInternalExchange(edge(), forTedisGet);
		const cause = new Error("Token grant store unavailable");
		vi.spyOn(db, "update").mockImplementationOnce(() => {
			throw cause;
		});

		await expect(
			bindExchangedToken(edge(), token, ["tedis", "get"]),
		).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			cause,
		});
	});

	it("admits exactly one call to its procedure and narrows scopes", async () => {
		const { edge, engine } = await setup();
		const context = edge({
			serviceBindingAuthorization: { source: "mcp-tool", toolId: "tool" },
		});
		const { token } = await brokerInternalExchange(context, forTedisGet);
		await expect(
			bindExchangedToken(context, token, ["tedis", "update"]),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		await bindExchangedToken(context, token, ["tedis", "get"]);
		expect(hasRequiredScope(context, "tedis:read")).toBe(true);
		expect(hasRequiredScope(context, "mcp:work.write")).toBe(false);
		expect(hasRequiredScope(context, "tedis:write")).toBe(false);
		expect(
			(
				await engine.query(
					"SELECT action FROM audit_events WHERE organization_id = $1 ORDER BY action",
					[ORG],
				)
			).rows,
		).toEqual([
			{ action: "token_exchange.issued" },
			{ action: "token_exchange.used" },
		]);
		await expect(
			bindExchangedToken(context, token, ["tedis", "get"]),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	it.each([
		["a different acting member", { descopeUserId: "member-other" }],
		["no acting member", { descopeUserId: undefined }],
		["a different tedi", { tediId: "00000000-0000-4000-8000-0000000000d2" }],
		[
			"a different organization",
			{ organizationId: "00000000-0000-4000-8000-0000000000c2" },
		],
	] as const)("refuses forwarding with %s", async (_label, overrides) => {
		const { edge } = await setup();
		const { token } = await brokerInternalExchange(edge(), forTedisGet);
		await expect(
			verifyForwardedExchangedToken(edge(overrides), token, "tedis/get"),
		).rejects.toThrow(/another caller/);
	});

	it.each([
		{
			label: "another signing key",
			audience: "tedix:api",
			wrongKey: true,
			refusal: /Invalid exchanged token/,
		},
		{
			label: "another audience",
			audience: "tedix:other",
			wrongKey: false,
			refusal: /Invalid exchanged token/,
		},
		{
			label: "no recorded grant",
			audience: "tedix:api",
			wrongKey: false,
			refusal: /revoked, used/,
		},
	])("refuses a token with $label", async ({ audience, wrongKey, refusal }) => {
		const { edge } = await setup();
		const scopes = forTedisGet.scopes;
		const { token } = await exchangeToken({
			subject: {
				sub: `tedi:${TEDI}`,
				organizationId: ORG,
				scopes,
				expiresAt: Math.floor(Date.now() / 1000) + 60,
			},
			actor: "service:mcp",
			audience,
			allowedAudiences: [audience],
			requestedScopes: scopes,
			consentedScopes: scopes,
			actorEntitlement: scopes,
			secret: wrongKey ? "another-secret" : await tokenExchangeSecret(env),
		});
		await expect(
			verifyForwardedExchangedToken(
				edge({ descopeUserId: undefined }),
				token,
				"tedis/get",
			),
		).rejects.toThrow(refusal);
	});

	it("lets an admin revoke a token but denies a member with settings permission", async () => {
		const { edge } = await setup();
		const { token, claims } = await brokerInternalExchange(edge(), forTedisGet);
		const input = { jti: claims.jti };
		await expect(revoker(edge(), "member").revoke(input)).rejects.toMatchObject(
			{
				code: "FORBIDDEN",
			},
		);
		await revoker(edge(), "admin").revoke(input);
		await expect(
			verifyForwardedExchangedToken(edge(), token, "tedis/get"),
		).rejects.toThrow(/revoked, used/);
	});
});
