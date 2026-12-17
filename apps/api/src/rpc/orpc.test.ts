import { call, os, ValidationError } from "@orpc/server";
import { extractJwtScopes, isPlatformPrincipal } from "@tedix/auth/types";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import * as z from "zod";
import { enteredSpans } from "../../test/stubs/cloudflare-workers";
import type { BaseContext } from "./orpc";
import {
	AUTHZ,
	createScopeMiddleware,
	hasConnectionCredentialResolutionAuthority,
	withConnectionCredentialResolutionAuthority,
	hasRequiredScope,
	userHoldsPermission,
	withAuthorization,
	withExactApiKeyScope,
	withPermission,
} from "./orpc-authorization";
import {
	authorizeOsShareRecipient,
	authorizeOsOutputExportRecipient,
} from "./os-share-authorization";
import {
	createError,
	createUnavailableError,
	createReasonedError,
	ErrorCodes,
	logProcedureCall,
	skipOutputValidation,
} from "./orpc";
import { isExternalAgentWorkloadExchangeCall } from "./forwarded-mcp-user";
import { resolveMcpServiceBindingAuthorization } from "./gateway-identity-headers";
import { withAuth } from "./orpc-forwarded-identity";

const shareAuthMocks = vi.hoisted(() => ({
	getWorkspaceResource: vi.fn(),
	resolveAvailability: vi.fn(),
	resolveUserTenantIdentityContext: vi.fn(),
	resolvePrincipalIdentity: vi.fn(),
}));

const jwtMocks = vi.hoisted(() => ({ validateToken: vi.fn() }));

const personalAuthMocks = vi.hoisted(() => ({
	getPersonalOrganization: vi.fn(),
	getMemberByUserId: vi.fn(),
	getMemberByCanonicalUserId: vi.fn(),
}));

vi.mock("@tedix/db/queries/organizations", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/organizations")>()),
	getPersonalOrganization: personalAuthMocks.getPersonalOrganization,
}));

vi.mock("@tedix/db/queries/member-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/member-reads")>()),
	getMemberByUserId: personalAuthMocks.getMemberByUserId,
	getMemberByCanonicalUserId: personalAuthMocks.getMemberByCanonicalUserId,
}));

vi.mock("@tedix/auth/jwt", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tedix/auth/jwt")>();
	return {
		...actual,
		validateToken: jwtMocks.validateToken.mockImplementation(
			actual.validateToken,
		),
	};
});

vi.mock("@tedix/db/queries/principal-identities", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("@tedix/db/queries/principal-identities")
		>();
	return {
		...actual,
		resolveUserTenantIdentityContext:
			shareAuthMocks.resolveUserTenantIdentityContext,
		resolvePrincipalIdentity:
			shareAuthMocks.resolvePrincipalIdentity.mockImplementation(
				actual.resolvePrincipalIdentity,
			),
	};
});

vi.mock(
	"@tedix/db/queries/os-workspaces/resources",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/os-workspaces/resources")
		>()),
		getOsWorkspaceResource: shareAuthMocks.getWorkspaceResource,
	}),
);

vi.mock(
	"../services/os-workspace-resource-availability",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../services/os-workspace-resource-availability")
		>()),
		resolveWorkspaceResourceAvailability: shareAuthMocks.resolveAvailability,
	}),
);

describe("OS share recipient authorization", () => {
	const source = {
		workspaceResourceId: "00000000-0000-4000-8000-000000000001",
		workspaceId: "00000000-0000-4000-8000-000000000002",
		providerId: "github",
		resourceType: "repository",
		providerResourceId: "tedix-hq/tedix",
		connectionScope: "tenant" as const,
		requiredScopes: ["repo:read"],
		operations: ["read"],
	};
	const envelope = { version: 1 as const, sources: [source] };
	const resource = {
		status: "active" as const,
		connectionScope: source.connectionScope,
		providerId: source.providerId,
		resourceType: source.resourceType,
		providerResourceId: source.providerResourceId,
		requiredScopes: JSON.stringify(source.requiredScopes),
	};

	const session = { batch: vi.fn(), getBookmark: () => null, prepare: vi.fn() };
	const env = {
		DB: { withSession: () => session } as unknown as D1Database,
		ENVIRONMENT: "development",
		DESCOPE_PROJECT_ID: "local-development-disabled",
		TEDIX_LOCAL_DEMO_ENABLED: "true",
	} as CloudflareEnv;
	const request = new Request("http://localhost/os-shared/open", {
		method: "POST",
		headers: { Authorization: "Bearer tedix-local-demo" },
	});
	const member = {
		organizationId: "org-1",
		canonicalUserId: "user-1",
		memberRole: "owner",
		memberPermissionOverrides: [],
	};

	beforeEach(() => {
		shareAuthMocks.getWorkspaceResource.mockReset().mockResolvedValue(resource);
		shareAuthMocks.resolveAvailability.mockReset().mockResolvedValue({
			status: "available",
			reason: null,
			checkedAt: "2026-09-22T10:00:00.000Z",
		});
		shareAuthMocks.resolveUserTenantIdentityContext
			.mockReset()
			.mockResolvedValue(member);
	});

	it.each([
		{ role: "use", accessEnvelope: undefined },
		{ role: "viewer", accessEnvelope: envelope },
	] as const)(
		"denies a $role share to an unauthenticated or other-tenant caller",
		async (share) => {
			const input = { organizationId: "org-1", ...share };
			await expect(
				authorizeOsShareRecipient(new Request(request.url), env, input),
			).resolves.toBe(false);

			shareAuthMocks.resolveUserTenantIdentityContext.mockResolvedValueOnce({
				...member,
				organizationId: "org-2",
			});
			await expect(
				authorizeOsShareRecipient(request, env, input),
			).resolves.toBe(false);
			expect(shareAuthMocks.getWorkspaceResource).not.toHaveBeenCalled();

			await expect(
				authorizeOsShareRecipient(request, env, input),
			).resolves.toBe(true);
			if (!share.accessEnvelope)
				expect(shareAuthMocks.getWorkspaceResource).not.toHaveBeenCalled();
		},
	);

	it("denies inactive members on both share and output-export paths", async () => {
		shareAuthMocks.resolveUserTenantIdentityContext.mockResolvedValue({
			...member,
			memberIsActive: false,
			memberRole: null,
		});
		await expect(
			authorizeOsShareRecipient(request, env, {
				organizationId: "org-1",
				role: "viewer",
			}),
		).resolves.toBe(false);
		await expect(
			authorizeOsOutputExportRecipient(request, env, {
				organizationId: "org-1",
				accessEnvelope: envelope,
			}),
		).resolves.toBe(false);
	});

	it.each([
		["missing", undefined],
		["removed", { ...resource, status: "removed" as const }],
		["provider mismatch", { ...resource, providerResourceId: "other/repo" }],
		["narrowed scopes", { ...resource, requiredScopes: "[]" }],
		["unverifiable provider", resource],
	])("fails closed for a %s live source", async (label, liveResource) => {
		shareAuthMocks.getWorkspaceResource.mockResolvedValue(liveResource);
		shareAuthMocks.resolveAvailability.mockResolvedValue({
			status: "check_failed",
		});
		await expect(
			authorizeOsShareRecipient(request, env, {
				organizationId: "org-1",
				role: "viewer",
				accessEnvelope: envelope,
			}),
		).resolves.toBe(false);
		if (label !== "unverifiable provider")
			expect(shareAuthMocks.resolveAvailability).not.toHaveBeenCalled();
	});
});

const withTestAuth = os.$context<BaseContext>().use(withAuth);

describe("API key lookup failures", () => {
	const lookupOutage = (procedure: string) => ({
		path: ["tedis", procedure],
		context: {
			url: new URL(`https://api/rpc/tedis/${procedure}`),
			env: { ENVIRONMENT: "production" },
			headers: new Headers({ "X-API-Key": "sk_live_provider" }),
			db: {
				query: {
					apiKeys: {
						findFirst: async () => {
							throw new Error("D1_ERROR: Network connection lost.");
						},
					},
				},
			},
		} as unknown as BaseContext,
	});

	it("reports embedded providers disabled, without running the handler, when the API-key lookup fails", async () => {
		const handler = vi.fn(async () => ({ enabled: true }));
		const guarded = withTestAuth
			.output(
				z.object({
					enabled: z.boolean(),
					unavailable: z.literal(true).optional(),
				}),
			)
			.handler(handler);
		await expect(
			call(guarded, undefined, lookupOutage("getEmbeddedProviderAvailability")),
		).resolves.toEqual({ enabled: false, unavailable: true });
		expect(handler).not.toHaveBeenCalled();
	});

	it("does not turn another route's API-key lookup outage into a non-retryable error", async () => {
		await expect(
			call(withTestAuth.handler(ok), undefined, lookupOutage("getStatus")),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	});
});

const userIssuer = "https://auth.tedix.dev/P2fictional";

function jwt(payload: Record<string, unknown>) {
	return `e30.${btoa(JSON.stringify(payload))}.signature`;
}

function forwardedUserContext(
	claims: Record<string, unknown>,
	db: unknown = {},
) {
	return {
		url: new URL("https://api/rpc/user/getMine"),
		env: { ENVIRONMENT: "production", DESCOPE_PROJECT_ID: "P2fictional" },
		headers: new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Caller-Type": "mcp-edge-user",
			"X-Forwarded-Authorization": "Bearer " + jwt(claims),
		}),
		serviceBindingPrincipal: "mcp-edge",
		db,
	} as unknown as BaseContext;
}

describe("forwarded MCP authentication failures", () => {
	const handler = vi.fn(async () => "ok");
	const guarded = withTestAuth.handler(handler);
	const run = (context: BaseContext) => call(guarded, undefined, { context });
	afterEach(() => {
		vi.restoreAllMocks();
		handler.mockClear();
	});
	function context(
		payload: Record<string, unknown>,
		failure = new Error("must not query"),
	) {
		const ctx = forwardedUserContext(payload, {
			select: () => {
				throw failure;
			},
		});
		ctx.headers.set("X-Tedix-Org-Id", "org_tedix");
		return ctx;
	}

	function localContext() {
		const ctx = context(
			{},
			createError(ErrorCodes.FORBIDDEN, "Identity lookup denied"),
		);
		Object.assign(ctx.env, {
			ENVIRONMENT: "development",
			DESCOPE_PROJECT_ID: "local-development-disabled",
			TEDIX_LOCAL_DEMO_ENABLED: "true",
		});
		ctx.headers.set("X-Forwarded-Authorization", "Bearer tedix-local-demo");
		ctx.headers.set("X-Tedix-Mcp-Caller-Scopes", "mcp:apps.read");
		return ctx;
	}

	it("does not skip identity authorization for the local demo credential", async () => {
		const ctx = localContext();
		await expect(run(ctx)).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: "Identity lookup denied",
		});
		expect(ctx.user?.sub).toBe("local-demo-owner");
		expect(ctx.authType).toBe("user");
		expect(ctx.user?.scopes).toContain("mcp:apps.read");
		expect(handler).not.toHaveBeenCalled();
	});

	it.each([
		{ env: { ENVIRONMENT: "production" } },
		{ env: { DESCOPE_PROJECT_ID: "real-project" } },
		{ env: { TEDIX_LOCAL_DEMO_ENABLED: "false" } },
		{ token: "wrong-demo-token" },
	])(
		"rejects local credentials outside their allowed configuration: %j",
		async ({ env, token }) => {
			const ctx = localContext();
			Object.assign(ctx.env, env);
			if (token)
				ctx.headers.set("X-Forwarded-Authorization", "Bearer " + token);
			await expect(run(ctx)).rejects.toMatchObject({
				code: "UNAUTHORIZED",
			});
			expect(handler).not.toHaveBeenCalled();
		},
	);

	it("reports dependency failures as unavailable without exposing SQL or admitting the request", async () => {
		const failure = new Error(
			"Failed query: select secret from organizations; params: private",
		);
		const ctx = context(
			{
				sub: "user-1",
				iss: "https://api.descope.com/project",
				exp: 4_000_000_000,
			},
			failure,
		);
		ctx.url = new URL("https://api/rpc/skills/mineCandidates");
		const info = vi.spyOn(console, "info").mockImplementation(() => {});
		const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
		await expect(run(ctx)).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: "Forwarded MCP identity resolution is temporarily unavailable",
			cause: failure,
		});
		expect(handler).not.toHaveBeenCalled();
		expect(
			JSON.stringify([...info.mock.calls, ...errorLog.mock.calls]),
		).not.toContain("private");
	});

	it("rejects an expired forwarded token before querying the database", async () => {
		await expect(run(context({ sub: "user-1", exp: 1 }))).rejects.toMatchObject(
			{
				code: "UNAUTHORIZED",
				message: "Forwarded MCP user token is expired",
			},
		);
		expect(handler).not.toHaveBeenCalled();
	});

	it("refuses the forwarded-user headers from any other internal caller", async () => {
		const ctx = context({ sub: "U-victim", exp: 4_000_000_000 });
		delete ctx.serviceBindingPrincipal;
		await expect(run(ctx)).rejects.toMatchObject({
			code: "FORBIDDEN",
			message:
				"A forwarded user identity is accepted only from the MCP gateway",
		});
		expect(handler).not.toHaveBeenCalled();
		expect(ctx.user).toBeUndefined();
	});
});

describe("forwarded MCP agentic-app user identity", () => {
	afterEach(async () => {
		const actual = await vi.importActual<
			typeof import("@tedix/db/queries/principal-identities")
		>("@tedix/db/queries/principal-identities");
		shareAuthMocks.resolvePrincipalIdentity
			.mockClear()
			.mockImplementation(actual.resolvePrincipalIdentity);
		personalAuthMocks.getMemberByUserId.mockReset();
	});
	const agenticIssuer =
		"https://api.descope.com/v1/apps/agentic/P2fictional/RSapp1";

	const principal = { sub: "U2fictionaluser", exp: 4_000_000_000 };
	const authenticatedContext = withTestAuth.handler(({ context }) => context);

	async function resolve(
		claims: Record<string, unknown>,
		edgeScopes?: string,
		trustedBinding = true,
	) {
		shareAuthMocks.resolvePrincipalIdentity.mockImplementation(
			async (_db, identity: { issuer: string; subject: string }, options) =>
				identity.issuer === userIssuer &&
				identity.subject === principal.sub &&
				options?.principalType === "user"
					? { principalId: "canonical-user" }
					: undefined,
		);
		const context = forwardedUserContext({
			...principal,
			iss: agenticIssuer,
			email: "ada@example.test",
			client_id: "cimd-client",
			...claims,
		});
		if (edgeScopes !== undefined)
			context.headers.set("X-Tedix-Mcp-Caller-Scopes", edgeScopes);
		if (!trustedBinding) context.headers.delete("X-Service-Binding");
		return call(authenticatedContext, undefined, { context });
	}

	it.each([
		{ organization: true, member: true },
		{ organization: false, member: true },
		{ organization: true, member: false },
	])(
		"denies a forwarded user lacking the organization or its membership: %j",
		async ({ organization, member }) => {
			const organizationId = "00000000-0000-4000-8000-000000000001";
			shareAuthMocks.resolvePrincipalIdentity.mockResolvedValue({
				principalId: "canonical-user",
			});
			personalAuthMocks.getMemberByUserId.mockResolvedValue(
				member
					? {
							organizationId,
							descopeUserId: principal.sub,
							userId: "canonical-user",
							kind: "human",
							status: "active",
							role: "owner",
						}
					: undefined,
			);
			const context = forwardedUserContext({
				...principal,
				iss: userIssuer,
				email: "ada@example.test",
			});
			context.url = new URL(
				"https://api/rpc/osWorkspaces/outputs/setSheetRange",
			);
			context.headers.set("X-Tedix-Org-Id", organizationId);
			const org = { id: organizationId, descopeTenantId: "org_fictional" };
			const findFirst = async () => (organization ? org : undefined);
			context.db = { query: { organizations: { findFirst } } } as never;
			const child = withTestAuth.handler(() => "ok");
			const denied = withTestAuth
				.use(AUTHZ.platformAdmin)
				.handler(() => "unexpected");

			const handler = vi.fn(async ({ context }: { context: BaseContext }) => {
				expect(context).toMatchObject({ organizationId, userRole: "owner" });
				expect(context.user?.dct).toBe("org_fictional");
				await expect(
					call(denied, undefined, { context }),
				).rejects.toMatchObject({ code: "FORBIDDEN" });
				const headers = new Headers(context.headers);
				headers.set("X-Forwarded-Authorization", "Bearer invalid");
				await expect(
					call(child, undefined, { context: { ...context, headers } }),
				).rejects.toMatchObject({ code: "UNAUTHORIZED" });
				return "ok";
			});
			const pending = call(withTestAuth.handler(handler), undefined, {
				context,
			});
			if (organization && member) await expect(pending).resolves.toBe("ok");
			else await expect(pending).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(personalAuthMocks.getMemberByUserId).toHaveBeenCalledWith(
				expect.anything(),
				organizationId,
				principal.sub,
			);
			expect(handler).toHaveBeenCalledTimes(organization && member ? 1 : 0);
		},
	);

	it.each([
		[
			"from another Descope project",
			{ iss: "https://api.descope.com/v1/apps/agentic/P2other/RSapp1" },
		],
		["delegated to an agent", { act: { sub: "TPAagent" } }],
	])("does not bind a token %s to a human user", async (_label, claims) => {
		expect((await resolve(claims)).userId).toBeUndefined();
	});

	it.each([
		{ scp: "mcp:work.read platform:admin" },
		{ scopes: ["mcp:work.read", "platform:admin"] },
		{
			scope: "mcp:work.read platform:admin",
			scp: "connections.admin",
			scopes: ["mcp:settings.admin"],
		},
	])(
		"does not lose the canonical user or let JWT scope claims exceed the consent ceiling: %j",
		async (claims) => {
			const context = await resolve(
				claims,
				"mcp:work.read connections.execute",
			);
			expect(context).toMatchObject({
				authType: "user",
				userId: "canonical-user",
			});
			expect(extractJwtScopes(context.user!)).toEqual(["mcp:work.read"]);
			expect(context.user).toMatchObject({
				scope: "mcp:work.read",
				scp: "mcp:work.read",
				scopes: ["mcp:work.read"],
			});
			expect(isPlatformPrincipal(context)).toBe(false);
		},
	);

	it.each([
		{ ceiling: "", scopes: [] },
		{ ceiling: undefined, scopes: ["mcp:work.read"] },
	])(
		"does not treat an empty consent ceiling as absent: %j",
		async ({ ceiling, scopes }) => {
			const context = await resolve({ scope: "mcp:work.read" }, ceiling);
			expect(extractJwtScopes(context.user!)).toEqual(scopes);
		},
	);

	it("does not authenticate a public caller from MCP forwarding headers", async () => {
		await expect(
			resolve({ scope: "mcp:work.read" }, "platform:admin", false),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		expect(shareAuthMocks.resolvePrincipalIdentity).not.toHaveBeenCalled();
	});

	it.each([
		[
			"an AIH client-credentials token",
			{ sub: "TPAclient1", email: undefined },
		],
		["a tedi token", { entityType: "tedi", tediId: "tedi-1" }],
		["a token without a subject", { sub: undefined }],
	])("rejects %s as a forwarded user", async (_label, claims) => {
		await expect(resolve(claims)).rejects.toMatchObject({
			code: "UNAUTHORIZED",
			message: "Forwarded MCP user token is not a user token",
		});
		expect(shareAuthMocks.resolvePrincipalIdentity).not.toHaveBeenCalled();
	});
});

describe("public user-session authentication", () => {
	afterEach(async () => {
		const actual =
			await vi.importActual<typeof import("@tedix/auth/jwt")>(
				"@tedix/auth/jwt",
			);
		jwtMocks.validateToken.mockReset().mockImplementation(actual.validateToken);
		shareAuthMocks.resolveUserTenantIdentityContext.mockReset();
		personalAuthMocks.getMemberByCanonicalUserId.mockReset();
	});

	const guarded = withTestAuth.handler(({ context }) => context);

	function authenticate(
		claims: Record<string, unknown> = {},
		{
			token = "header.payload.sig",
			memberIsActive = true as boolean | null,
		} = {},
	) {
		jwtMocks.validateToken.mockResolvedValue({
			iss: userIssuer,
			sub: "U2fictionaluser",
			email: "ada@example.test",
			dct: "org_fictional",
			exp: 4_000_000_000,
			...claims,
		});
		shareAuthMocks.resolveUserTenantIdentityContext.mockResolvedValue({
			organizationId: "org-1",
			canonicalUserId: "canonical-user",
			memberId: "member-1",
			memberUserId: "canonical-user",
			memberDescopeUserId: "U2fictionaluser",
			memberIsActive,
			memberRole: memberIsActive ? "owner" : null,
			memberPermissionOverrides: [],
		});
		personalAuthMocks.getMemberByCanonicalUserId.mockResolvedValue(
			memberIsActive === null
				? undefined
				: {
						userId: "canonical-user",
						kind: "human",
						status: memberIsActive ? "active" : "deactivated",
						role: "owner",
					},
		);
		const context = {
			url: new URL("https://api/rpc/organizations/listMine"),
			env: {
				ENVIRONMENT: "production",
				DB: {
					withSession: () => ({ prepare: vi.fn(), batch: vi.fn() }),
				},
				DESCOPE_PROJECT_ID: "P2fictional",
			},
			headers: new Headers({ Authorization: `Bearer ${token}` }),
			db: {},
		} as unknown as BaseContext;
		return call(guarded, undefined, { context });
	}

	it("does not bind a session to token claims instead of persisted membership", async () => {
		const context = await authenticate({ aud: "P2fictional", drn: "DS" });
		expect(context.authType).toBe("user");
		expect(context.organizationMembership).toMatchObject({
			organizationId: "org-1",
			subject: "U2fictionaluser",
			status: "active",
			role: "owner",
			id: "member-1",
			userId: "canonical-user",
		});
		const bootstrap = await authenticate(
			{ roles: ["admin"] },
			{ memberIsActive: null },
		);
		expect(bootstrap.userRole).toBe("admin");
		expect(bootstrap.organizationMembership).toBeUndefined();
	});

	it("does not fail sign-in on one transient tenant identity read failure", async () => {
		const resolve = shareAuthMocks.resolveUserTenantIdentityContext;
		resolve.mockRejectedValueOnce(new Error("D1_ERROR: internal error"));
		await expect(authenticate()).resolves.toMatchObject({
			organizationId: "org-1",
		});
		expect(resolve).toHaveBeenCalledTimes(2);
	});

	it.each(["deactivated", "invited", null])(
		"rejects a %s personal membership without a tenant claim",
		async (status) => {
			shareAuthMocks.resolvePrincipalIdentity.mockResolvedValueOnce({
				principalId: "canonical-user",
			});
			personalAuthMocks.getPersonalOrganization.mockResolvedValueOnce({
				id: "personal-org",
			});
			personalAuthMocks.getMemberByUserId.mockResolvedValueOnce({
				role: "admin",
				status,
				customPermissions: ["apps:delete"],
			});
			await expect(
				authenticate({
					dct: undefined,
					roles: ["admin"],
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		},
	);

	it("rejects an inactive member despite stale token admin claims and permits reactivation", async () => {
		const claims = {
			roles: ["admin"],
			permissions: ["settings:manage"],
		};
		await expect(
			authenticate(claims, { memberIsActive: false }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		const context = await authenticate(claims);
		expect(context?.userRole).toBe("owner");
		expect(userHoldsPermission(context!, "settings:manage")).toBe(true);
	});

	it.each([
		[
			"an MCP OAuth token whose audience includes the project",
			{
				iss: "https://api.descope.com/v1/apps/agentic/P2fictional/RSconnect",
				aud: ["https://client.example/cimd.json", "P2fictional"],
				azp: "https://client.example/cimd.json",
			},
		],
		[
			"a token naming an OAuth client",
			{ iss: "https://auth.tedix.dev/P2fictional", client_id: "cimd-client" },
		],
		[
			"an OAuth token whose issuer the SDK rewrote",
			{ iss: "P2fictional" },
			jwt({
				iss: "https://api.descope.com/v1/apps/agentic/P2fictional/RSconnect",
				sub: "U2fictionaluser",
				exp: 4_000_000_000,
			}),
		],
	])("rejects %s", async (_label, claims, token?: string) => {
		await expect(authenticate(claims, { token })).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		expect(
			shareAuthMocks.resolveUserTenantIdentityContext,
		).not.toHaveBeenCalled();
	});
});

const mcpToolHeader = (toolId: string) =>
	new Headers({ "X-Tedix-Mcp-Tool-Id": toolId });

describe("MCP service-binding authorization delegation", () => {
	const toolId = "create_os_output";
	const headers = mcpToolHeader(toolId);

	it.each([{ tediId: "tedi-1" }, { externalAgentPrincipalId: "principal-1" }])(
		"does not drop tool delegation for a verified machine principal: %j",
		(principal) => {
			expect(resolveMcpServiceBindingAuthorization(headers, principal)).toEqual(
				{ source: "mcp-tool", toolId },
			);
		},
	);

	it("rejects an unverified caller and an invalid tool id", () => {
		expect(resolveMcpServiceBindingAuthorization(headers, {})).toBeUndefined();
		expect(
			resolveMcpServiceBindingAuthorization(mcpToolHeader("../admin"), {
				externalAgentPrincipalId: "principal-1",
			}),
		).toBeUndefined();
	});
});

describe("connection credential resolution authority", () => {
	const granted: Partial<BaseContext> = {
		authType: "service-binding",
		gatewayEndUserId: "user-1",
		headers: mcpToolHeader("products.search"),
		tediScopes: ["connections.read"],
	};
	const guarded = os
		.$context<BaseContext>()
		.use(
			withAuthorization(
				{
					handlerOwnedUserAuthorization:
						"Internal credential provenance is checked below.",
				},
				"connections.read",
			),
		)
		.use(withConnectionCredentialResolutionAuthority)
		.handler(() => "credential-resolved");
	const resolve = (context: Partial<BaseContext>) =>
		call(guarded, undefined, { context: context as BaseContext });

	it.each(["connections.read", "connections.execute"])(
		"does not refuse credential resolution to a verified MCP human with %s",
		async (scope) => {
			await expect(resolve({ ...granted, tediScopes: [scope] })).resolves.toBe(
				"credential-resolved",
			);
		},
	);

	it.each([
		["missing actor", { gatewayEndUserId: undefined }],
		["missing scope", { tediScopes: [] }],
		["unbounded tool", { headers: mcpToolHeader("../admin") }],
		["direct user", { authType: "user", user: { sub: "user-1" } }],
	] satisfies [string, Partial<BaseContext>][])(
		"denies resolution with %s",
		async (_label, overrides) => {
			// Tool delegation can satisfy the outer scope guard, but it must not
			// replace the granular grant required by the credential guard.
			await expect(
				resolve({
					...granted,
					serviceBindingAuthorization: {
						source: "mcp-tool",
						toolId: "products.search",
					},
					...overrides,
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		},
	);

	it("does not lock platform principals out of credential resolution", () => {
		expect(
			hasConnectionCredentialResolutionAuthority({
				...apiKeyContext("platform:admin"),
				headers: new Headers(),
			}),
		).toBe(true);
	});
});

describe("external-agent workload exchange marker", () => {
	const headers = new Headers({
		"X-Tedix-Caller-Type": "mcp-edge-external-agent-workload-exchange",
	});

	it.each([
		["authorizeWorkloadSession", true],
		["issueMcpCredential", true],
		["openSession", false],
	] as const)(
		"limits the workload exchange marker to exchange operations: %s",
		(operation, allowed) => {
			const url = new URL("https://api/rpc/externalAgentIdentity/" + operation);
			expect(isExternalAgentWorkloadExchangeCall(headers, url)).toBe(allowed);
		},
	);
});

describe("logProcedureCall", () => {
	const context = {
		env: { ENVIRONMENT: "production" },
	} as unknown as BaseContext;
	const fail = (path: string, error: unknown, input?: unknown) =>
		logProcedureCall({
			context,
			path: path.split("."),
			input,
			next: () => Promise.reject(error),
		});
	afterEach(() => vi.restoreAllMocks());

	it("does not record procedure results in trace spans", async () => {
		enteredSpans.length = 0;
		const next = async () => "private result";
		await expect(
			logProcedureCall({ context, path: ["apps", "list"], next }),
		).resolves.toBe("private result");
		expect(enteredSpans).toEqual([
			{
				name: "tedix.api.orpc",
				attributes: { "tedix.orpc.procedure": "apps.list" },
			},
		]);
	});

	it("caps flattened validation issues and omits nested messages and values", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const privateValue = "private-validation-value";
		const schema = z.object({
			items: z.union([
				z.array(z.uuid({ error: privateValue })),
				z.array(z.string().min(100)),
			]),
		});
		const { error } = schema.safeParse(
			{ items: Array.from({ length: 12 }, () => privateValue) },
			{ reportInput: true },
		);
		await expect(
			fail(
				"apps.create",
				createError(
					ErrorCodes.BAD_REQUEST,
					"Input validation failed",
					new ValidationError({
						message: "Input validation failed",
						issues: error!.issues,
					}),
				),
			),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(warn.mock.calls[0]?.[1]).toMatchObject({
			validationIssues: Array.from({ length: 10 }, (_, index) => ({
				path: `items[0].${index}`,
				code: "invalid_format",
			})),
		});
		expect(JSON.stringify(warn.mock.calls)).not.toContain(privateValue);
	});

	it.each([
		["externalAgentIdentity.openSession", "D1_ERROR: Network connection lost"],
		["billing.getAgentUsage", "timeout exceeded when trying to connect"],
		["apps.getBySlugWithTools", "Connection terminated unexpectedly"],
	])(
		"classifies a %s database outage as unavailable without exposing its query",
		async (path, cause) => {
			const log = vi.spyOn(console, "error").mockImplementation(() => {});
			await expect(
				fail(path, new Error("secret SQL", { cause: new Error(cause) })),
			).rejects.toMatchObject({
				code: "SERVICE_UNAVAILABLE",
				message: "Database temporarily unavailable; retry shortly",
			});
			expect(log.mock.calls[0]?.[1]).toMatchObject({
				code: "SERVICE_UNAVAILABLE",
				reason: "database_unavailable",
			});
			expect(JSON.stringify(log.mock.calls)).not.toContain("secret SQL");
		},
	);

	it("keeps a non-connection Postgres error a 500", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const cause = Object.assign(new Error('relation "apps" does not exist'), {
			code: "42P01",
		});
		await expect(
			fail(
				"apps.getBySlugWithTools",
				new Error("Connection terminated unexpectedly in SQL text", {
					cause,
				}),
			),
		).rejects.not.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		expect(log.mock.calls[0]?.[1]).toMatchObject({
			code: "INTERNAL_SERVER_ERROR",
		});
		expect(log.mock.calls[0]?.[1]).not.toHaveProperty(
			"reason",
			"database_unavailable",
		);
	});

	it("classifies a Durable Object reset as retryable unavailability", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const reset = Object.assign(
			new Error("Durable Object reset because its code was updated."),
			{ durableObjectReset: true },
		);
		await expect(
			fail("workItems.heartbeatAttempt", reset),
		).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			data: { reason: "durable_object_reset" },
		});
		expect(log.mock.calls[0]?.[1]).toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			reason: "durable_object_reset",
		});
	});

	it("logs a stable reason code only when it is a short machine token", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const forbid = (reason?: string) =>
			fail(
				"apps.list",
				reason
					? createReasonedError(ErrorCodes.FORBIDDEN, reason, "free text")
					: createError(ErrorCodes.FORBIDDEN, "no reason"),
			).catch(() => {});
		await forbid("org_scope_missing");
		await forbid("Bearer sk_live free text");
		await forbid();
		await expect(
			fail(
				"connections.fetchOrgToken",
				createUnavailableError(
					"credential_lookup_unavailable",
					"secret lookup text",
					"tenant_latest:500",
				),
			),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });

		expect(warn.mock.calls[0]?.[1]).toMatchObject({
			code: "FORBIDDEN",
			reason: "org_scope_missing",
		});
		expect(warn.mock.calls[1]?.[1]).not.toHaveProperty("reason");
		expect(warn.mock.calls[2]?.[1]).not.toHaveProperty("reason");
		expect(log.mock.calls[0]?.[1]).toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			reason: "credential_lookup_unavailable",
			reasonDetail: "tenant_latest:500",
		});
		const logged = JSON.stringify([...warn.mock.calls, ...log.mock.calls]);
		expect(logged).not.toContain("sk_live");
		expect(logged).not.toContain("secret lookup text");
	});

	it("logs only the Work Item ID from a specification conflict request", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		await expect(
			fail(
				"workItems.updateSpecification",
				createError(ErrorCodes.CONFLICT, "Work changed before update"),
				{
					id: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA",
					title: "private Work title",
				},
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(warn.mock.calls[0]?.[1]).toMatchObject({
			code: "CONFLICT",
			workItemId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			conflict: "refused",
			update: "edit",
		});
		expect(JSON.stringify(warn.mock.calls)).not.toContain("private Work title");
	});

	it("never logs request payloads, tokens, messages, validation values, or non-Error throws", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
		const secret = "sk_live_should_never_reach_logs";
		const error = createError(
			ErrorCodes.BAD_REQUEST,
			`invalid token ${secret}`,
			{
				issues: [
					{
						path: ["credentials", "token"],
						message: `request payload contained ${secret}`,
						input: { authorization: secret },
					},
				],
				body: { prompt: secret },
			},
		);
		const thrown = { body: `Bearer ${secret}` };

		await expect(fail("apps.create", error)).rejects.toThrow(secret);
		await expect(fail("apps.sync", thrown)).rejects.toEqual(thrown);

		const serializedLog = JSON.stringify([
			...warn.mock.calls,
			...errorLog.mock.calls,
		]);
		expect(serializedLog).not.toContain(secret);
		expect(serializedLog).not.toContain("request payload contained");
		expect(serializedLog).toContain("credentials.token");
		expect(serializedLog).toContain("sha256");
		expect(serializedLog).toContain("thrownValueRedacted");
	});
});

describe("ErrorCodes stay oRPC standard codes", () => {
	// oRPC v2 exports neither its status table nor a fallback helper, so this
	// mirrors COMMON_ORPC_ERROR_DEFS: an unrecognised code silently becomes 500.
	const ORPC_STANDARD_CODES = new Set(
		`BAD_REQUEST UNAUTHORIZED FORBIDDEN NOT_FOUND METHOD_NOT_SUPPORTED
		NOT_ACCEPTABLE TIMEOUT CONFLICT PRECONDITION_FAILED PAYLOAD_TOO_LARGE
		UNSUPPORTED_MEDIA_TYPE UNPROCESSABLE_CONTENT TOO_MANY_REQUESTS
		CLIENT_CLOSED_REQUEST INTERNAL_SERVER_ERROR NOT_IMPLEMENTED BAD_GATEWAY
		SERVICE_UNAVAILABLE GATEWAY_TIMEOUT`.split(/\s+/),
	);

	it("does not let an error code silently become HTTP 500", () => {
		const codes = Object.values(ErrorCodes);
		expect(codes.filter((code) => !ORPC_STANDARD_CODES.has(code))).toEqual([]);
	});
});

const forbidden = { code: "FORBIDDEN" };
const ok = () => "ok";
const testProcedure = os.$context<BaseContext>();
const userContext = (user: Partial<NonNullable<BaseContext["user"]>> = {}) => ({
	authType: "user" as const,
	user: { sub: "user-1", ...user },
});
const apiKeyContext = (...scopes: string[]) => ({
	authType: "apikey" as const,
	apiKey: { id: "key-1", name: "key", organizationId: "org-1", scopes },
});
const m2mContext = (scope: string) => ({
	authType: "m2m" as const,
	serviceAccount: { clientId: "service-1", scope },
});

describe("procedure scope enforcement", () => {
	it("denies an OIDC user without the procedure scope but not a Descope session", async () => {
		const guarded = testProcedure
			.use(createScopeMiddleware("apps:write"))
			.handler(ok);
		const run = (oidcScopes?: string[]) =>
			call(guarded, undefined, {
				context: { ...userContext(), oidcScopes } as BaseContext,
			});
		await expect(run(["apps:read"])).rejects.toMatchObject(forbidden);
		await expect(run(["apps:write"])).resolves.toBe("ok");
		await expect(run()).resolves.toBe("ok");
	});

	it.each([
		[apiKeyContext("platform:admin"), "apps:write"],
		[m2mContext("platform:admin"), "apps:write"],
		[apiKeyContext("mcp:content"), "mcp:content.read"],
		[m2mContext("mcp:content"), "mcp:content.admin"],
		[apiKeyContext("mcp:content.read"), "mcp:content.write"],
	])("rejects broader or insufficient grants for %j → %s", (context, scope) => {
		expect(hasRequiredScope(context, scope)).toBe(false);
	});

	it("does not let a tedi JWT admin or wildcard scope stand in for an exact scope", () => {
		const permits = (...tediScopes: string[]) =>
			hasRequiredScope({ authType: "tedi", tediScopes }, "apps:write");
		expect(permits("apps:write")).toBe(true);
		expect(permits("platform:admin", "*")).toBe(false);
		expect(permits()).toBe(false);
	});
});

describe("composite two-plane authorization", () => {
	const guarded = testProcedure
		.use(withAuthorization("apps:read", "apps:read"))
		.handler(ok);
	const read = (context: Partial<BaseContext>) =>
		call(guarded, undefined, { context: context as BaseContext });

	it.each([
		["users", userContext({ permissions: ["apps:read"] }), userContext()],
		["API keys", apiKeyContext("apps:read"), apiKeyContext("apps:write")],
		[
			"service bindings",
			{ authType: "service-binding", tediScopes: ["apps:read"] },
			{ authType: "service-binding" },
		],
	] satisfies [string, Partial<BaseContext>, Partial<BaseContext>][])(
		"denies %s without procedure authority",
		async (_label, allowed, denied) => {
			await expect(read(allowed)).resolves.toBe("ok");
			await expect(read(denied)).rejects.toMatchObject(forbidden);
		},
	);

	it("does not refuse a binding carrying verified MCP tool delegation", async () => {
		await expect(
			read({
				authType: "service-binding",
				serviceBindingAuthorization: {
					source: "mcp-tool",
					toolId: "apps:list",
				},
			}),
		).resolves.toBe("ok");
	});

	it("does not treat settings administration as platform admin", async () => {
		const platform = testProcedure.use(AUTHZ.platformAdmin).handler(ok);
		const run = (user: Parameters<typeof userContext>[0]) =>
			call(platform, undefined, { context: userContext(user) as BaseContext });
		await expect(run({ roles: ["platform-admin"] })).resolves.toBe("ok");
		await expect(run({ scope: "platform:admin" })).resolves.toBe("ok");
		await expect(run({ scope: "mcp:settings.admin" })).rejects.toMatchObject(
			forbidden,
		);
	});

	it("does not honor home-tenant token permissions under a cross-tenant override", async () => {
		const override = { crossTenantOverrideActive: true };
		await expect(
			read({
				...override,
				...userContext({ permissions: ["apps:read"], roles: ["owner"] }),
			}),
		).rejects.toMatchObject(forbidden);
		await expect(
			read({ ...override, ...userContext(), userRole: "owner" }),
		).resolves.toBe("ok");
	});

	it("denies a demoted admin whose token still claims team management", async () => {
		const manageTeam = testProcedure
			.use(withPermission("team:manage"))
			.handler(ok);
		const token = userContext({
			permissions: ["team:manage"],
			roles: ["admin"],
		});
		const changeTeam = (userRole: string) =>
			call(manageTeam, undefined, {
				context: { ...token, userRole } as BaseContext,
			});
		await expect(changeTeam("admin")).resolves.toBe("ok");
		await expect(changeTeam("member")).rejects.toMatchObject(forbidden);
	});

	it("refuses an omitted or empty human authorization declaration", () => {
		if (false) {
			// @ts-expect-error A missing human plane must not compile.
			withAuthorization(null, "apps:read");
		}
		expect(() => withAuthorization([] as never, "apps:read")).toThrow();
		expect(() =>
			withAuthorization({ anyOf: [] as never }, "apps:read"),
		).toThrow();
		expect(() =>
			withAuthorization(
				{ handlerOwnedUserAuthorization: "too short" },
				"apps:read",
			),
		).toThrow();
	});

	describe("handler-owned human authorization", () => {
		const identityBound = testProcedure
			.use(
				withAuthorization(
					{
						handlerOwnedUserAuthorization:
							"The handler binds the record to the authenticated subject.",
					},
					"mcp:work.write",
					"work:steer",
				),
			)
			.handler(({ context }) => context.user?.sub ?? "ok");
		const run = (context: Partial<BaseContext>) =>
			call(identityBound, undefined, { context: context as BaseContext });

		it("does not lock a human out of an identity-bound handler for lacking token permissions", async () => {
			await expect(run(userContext())).resolves.toBe("user-1");
		});

		it.each(["work:steer", "mcp:work.write"])(
			"does not refuse a binding holding %s",
			async (scope) => {
				await expect(
					run({ authType: "service-binding", tediScopes: [scope] }),
				).resolves.toBe("ok");
			},
		);

		it.each([
			{ authType: "service-binding", tediScopes: ["work:accept"] },
			{ authType: "tedi", tediScopes: ["work:steer"] },
			apiKeyContext("work:steer"),
			m2mContext("work:steer"),
			{ ...userContext(), oidcScopes: ["work:steer"] },
		] satisfies Partial<BaseContext>[])(
			"denies inadequate steering authority: %j",
			async (context) => {
				await expect(run(context)).rejects.toMatchObject(forbidden);
			},
		);
	});
});

describe("exact API-key scope authorization", () => {
	const guarded = testProcedure
		.use(withExactApiKeyScope("os:fleet-run"))
		.handler(ok);
	const run = (context: Partial<BaseContext>) =>
		call(guarded, undefined, { context: context as BaseContext });

	it("does not refuse an API key holding the literal fleet scope", async () => {
		await expect(run(apiKeyContext("os:fleet-run"))).resolves.toBe("ok");
	});

	it.each([
		apiKeyContext(),
		apiKeyContext("*"),
		apiKeyContext("platform:admin"),
		apiKeyContext("os:fleet-run", "*"),
		userContext({ roles: ["platform-admin"] }),
		{ authType: "service-binding", serviceBinding: { caller: "trusted" } },
	] satisfies Partial<BaseContext>[])(
		"rejects broader or ineligible credentials: %j",
		async (context) => {
			await expect(run(context)).rejects.toMatchObject(forbidden);
		},
	);
});

it("does not disable output validation on the unwrapped procedure", async () => {
	const malformedProcedure = os
		.output(z.object({ n: z.number() }))
		.handler(() => ({ n: "not-a-number" }) as unknown as { n: number });

	await expect(
		call(malformedProcedure, undefined, { context: {} }),
	).rejects.toThrow(/output validation/i);
	await expect(
		call(skipOutputValidation(malformedProcedure), undefined, { context: {} }),
	).resolves.toEqual({ n: "not-a-number" });
});

it("blocks demo sending before authentication or any handler runs", async () => {
	const reached = vi.fn(ok);
	const act = withTestAuth
		.input(z.object({ action: z.string() }))
		.handler(reached);
	const path = ["workInteractions", "outbound", "act"];
	const context = {
		url: new URL("https://api/rpc/workInteractions/outbound/act"),
		env: { TEDIX_DEMO_SENDING_OFF: "true" },
		headers: new Headers(),
		db: {},
	} as unknown as BaseContext;
	await expect(
		call(act, { action: "approve_send" }, { context, path }),
	).rejects.toMatchObject(forbidden);
	expect(reached).not.toHaveBeenCalled();
});

describe("approved tool role authority", () => {
	const guarded = os
		.$context<BaseContext>()
		.use(withAuth)
		.use(createScopeMiddleware("settings:write"))
		.handler(({ context }) => ({
			role: context.userRole,
			approver: context.approvedToolUserId,
			authType: context.authType,
		}));
	function context(principal = "mcp-edge", scopes = "settings:write") {
		return {
			env: {},
			db: {},
			organizationId: "fictional-org",
			serviceBindingPrincipal: principal,
			url: new URL("https://api/rpc/organizations/update"),
			headers: new Headers({
				"X-Service-Binding": "true",
				"X-Tedix-Acting-User": "requester",
				"X-Tedix-Tedi-Scopes": scopes,
				"X-Tedix-Approved-Tool-User": "approver",
			}),
		} as unknown as BaseContext;
	}
	const run = (ctx: BaseContext) => call(guarded, undefined, { context: ctx });
	it.each(["owner", "admin"])(
		"does not let an approved %s role bypass the tool scope",
		async (role) => {
			personalAuthMocks.getMemberByUserId.mockResolvedValue({
				role,
				status: "active",
			});
			const ctx = context();
			expect(await run(ctx)).toEqual({
				role,
				approver: "approver",
				authType: "service-binding",
			});
			expect(ctx.user).toBeUndefined();
			await expect(
				run(context("mcp-edge", "work:write")),
			).rejects.toMatchObject(forbidden);
		},
	);
	it("refuses a role grant from another service", async () => {
		await expect(run(context("other-worker"))).rejects.toMatchObject(forbidden);
	});
});
