import { call, os } from "@orpc/server";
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
	hasOsReadAuthorization,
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
	ErrorCodes,
	isAuthInfrastructureError,
	logProcedureCall,
	skipOutputValidation,
} from "./orpc";
import {
	isExternalAgentWorkloadExchangeCall,
	resolveMcpServiceBindingAuthorization,
	withAuth,
} from "./orpc-forwarded-identity";

describe("optional Home document authorization", () => {
	it.each(["os:read", "settings:manage"])(
		"accepts the same human permission as OS reads: %s",
		(permission) => {
			expect(
				hasOsReadAuthorization({
					authType: "user",
					user: { sub: "operator", permissions: [permission], roles: [] },
				} as BaseContext),
			).toBe(true);
		},
	);
	it("does not trust another tenant's token permissions", () => {
		expect(
			hasOsReadAuthorization({
				authType: "user",
				crossTenantOverrideActive: true,
				user: { sub: "operator", permissions: ["os:read"], roles: [] },
			} as BaseContext),
		).toBe(false);
	});
	it.each(["apikey", "tedi", "service-binding", "m2m"])(
		"requires apps:read for a %s principal",
		(authType) => {
			const context = {
				authType,
				apiKey: { scopes: ["tedis:write"] },
				tediScopes: ["tedis:write"],
				serviceAccount: { scope: "tedis:write" },
			} as BaseContext;
			expect(hasOsReadAuthorization(context)).toBe(false);
			expect(
				hasOsReadAuthorization({
					...context,
					apiKey: { scopes: ["apps:read"] },
					tediScopes: ["apps:read"],
					serviceAccount: { scope: "apps:read" },
				} as BaseContext),
			).toBe(true);
		},
	);
});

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

vi.mock("@tedix/db/queries/organization-members", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/organization-members")
	>()),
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

vi.mock("@tedix/db/queries/os-workspaces/resources", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("@tedix/db/queries/os-workspaces/resources")
		>();
	return {
		...actual,
		getOsWorkspaceResource: shareAuthMocks.getWorkspaceResource,
	};
});

vi.mock(
	"../services/os-workspace-resource-availability",
	async (importOriginal) => {
		const actual =
			await importOriginal<
				typeof import("../services/os-workspace-resource-availability")
			>();
		return {
			...actual,
			resolveWorkspaceResourceAvailability: shareAuthMocks.resolveAvailability,
		};
	},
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
		id: source.workspaceResourceId,
		organizationId: "org-1",
		workspaceId: source.workspaceId,
		slot: "repository",
		providerId: source.providerId,
		connectionScope: source.connectionScope,
		requiredScopes: JSON.stringify(source.requiredScopes),
		resourceType: source.resourceType,
		providerResourceId: source.providerResourceId,
		name: "Tedix",
		metadata: "{}",
		status: "active" as const,
		createdByKind: "user" as const,
		createdById: "user-1",
		createdAt: "2026-09-22T10:00:00.000Z",
		updatedAt: "2026-09-22T10:00:00.000Z",
		removedAt: null,
	};

	const session = { batch: vi.fn(), getBookmark: () => null, prepare: vi.fn() };
	const env = {
		DB: { withSession: () => session } as unknown as D1Database,
		ENVIRONMENT: "development",
		DESCOPE_PROJECT_ID: "local-development-disabled",
		TEDIX_LOCAL_DEMO_ENABLED: "true",
	} as CloudflareEnv;
	const request = new Request("http://localhost/os-shared/token", {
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
	] as const)("checks the JWT and tenant for a $role share", async (share) => {
		const input = { organizationId: "org-1", ...share };
		await expect(
			authorizeOsShareRecipient(new Request(request.url), env, input),
		).resolves.toBe(false);

		shareAuthMocks.resolveUserTenantIdentityContext.mockResolvedValueOnce({
			...member,
			organizationId: "org-2",
		});
		await expect(authorizeOsShareRecipient(request, env, input)).resolves.toBe(
			false,
		);
		expect(shareAuthMocks.getWorkspaceResource).not.toHaveBeenCalled();

		await expect(authorizeOsShareRecipient(request, env, input)).resolves.toBe(
			true,
		);
		if (!share.accessEnvelope)
			expect(shareAuthMocks.getWorkspaceResource).not.toHaveBeenCalled();
	});

	it("denies inactive members on both share and output-export paths", async () => {
		shareAuthMocks.resolveUserTenantIdentityContext.mockResolvedValue({
			organizationId: "org-1",
			canonicalUserId: "user-1",
			memberIsActive: false,
			memberRole: null,
			memberPermissionOverrides: null,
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
	])("fails closed for a %s live source", async (_label, liveResource) => {
		shareAuthMocks.getWorkspaceResource.mockResolvedValue(liveResource);
		await expect(
			authorizeOsShareRecipient(request, env, {
				organizationId: "org-1",
				role: "viewer",
				accessEnvelope: envelope,
			}),
		).resolves.toBe(false);
		expect(shareAuthMocks.resolveAvailability).not.toHaveBeenCalled();
	});

	it("fails closed when provider availability cannot be verified", async () => {
		shareAuthMocks.resolveAvailability.mockResolvedValue({
			status: "check_failed",
			reason: "Provider unavailable",
			checkedAt: "2026-09-22T10:00:00.000Z",
		});
		await expect(
			authorizeOsShareRecipient(request, env, {
				organizationId: "org-1",
				role: "viewer",
				accessEnvelope: envelope,
			}),
		).resolves.toBe(false);
	});
});

describe("user authentication infrastructure failures", () => {
	it("stops credential fallback for a retryable organization lookup failure", () => {
		expect(
			isAuthInfrastructureError(
				createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Organization identity is temporarily unavailable",
				),
			),
		).toBe(true);
		expect(
			isAuthInfrastructureError(
				createError(ErrorCodes.FORBIDDEN, "Organization scope is required"),
			),
		).toBe(false);
	});
});

describe("API key lookup failures", () => {
	it("returns a typed fail-closed answer for embedded availability", async () => {
		const handler = vi.fn(async () => ({ enabled: true }));
		const guarded = os
			.$context<BaseContext>()
			.use(withAuth)
			.output(
				z.object({
					enabled: z.boolean(),
					unavailable: z.literal(true).optional(),
				}),
			)
			.handler(handler);
		const ctx = {
			url: new URL("https://api/rpc/tedis/getEmbeddedProviderAvailability"),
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
		} as unknown as BaseContext;
		await expect(
			call(guarded, undefined, {
				context: ctx,
				path: ["tedis", "getEmbeddedProviderAvailability"],
			}),
		).resolves.toEqual({ enabled: false, unavailable: true });
		expect(handler).not.toHaveBeenCalled();
	});

	it("keeps other API-key lookup outages unavailable errors", async () => {
		const guarded = os
			.$context<BaseContext>()
			.use(withAuth)
			.handler(() => "ok");
		const ctx = {
			url: new URL("https://api/rpc/tedis/getStatus"),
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
		} as unknown as BaseContext;
		await expect(
			call(guarded, undefined, {
				context: ctx,
				path: ["tedis", "getStatus"],
			}),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	});
});

const withTestAuth = os.$context<BaseContext>().use(withAuth);
const userIssuer = "https://auth.tedix.dev/P2fictional";

function jwt(payload: Record<string, unknown>) {
	return `e30.${btoa(JSON.stringify(payload))}.signature`;
}

describe("forwarded MCP authentication failures", () => {
	const handler = vi.fn(async () => "ok");
	const guarded = withTestAuth.handler(handler);
	afterEach(() => {
		vi.restoreAllMocks();
		handler.mockClear();
	});
	function context(payload: Record<string, unknown>, failure: Error) {
		const token = jwt(payload);
		return {
			url: new URL("https://api/rpc/osWorkspaces/outputs/get"),
			env: { ENVIRONMENT: "production", DESCOPE_PROJECT_ID: "real-project" },
			headers: new Headers({
				"X-Service-Binding": "true",
				"X-Tedix-Caller-Type": "mcp-edge-user",
				"X-Forwarded-Authorization": `Bearer ${token}`,
				"X-Tedix-Org-Id": "org_tedix",
			}),
			serviceBindingPrincipal: "mcp-edge",
			db: {
				select: () => {
					throw failure;
				},
			},
		} as unknown as BaseContext;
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

	it("resolves the internal local credential as a user without skipping identity authorization", async () => {
		const ctx = localContext();
		await expect(
			call(guarded, undefined, { context: ctx }),
		).rejects.toMatchObject({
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
			await expect(
				call(guarded, undefined, { context: ctx }),
			).rejects.toMatchObject({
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
		await expect(
			call(guarded, undefined, { context: ctx }),
		).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: "Forwarded MCP identity resolution is temporarily unavailable",
			cause: failure,
		});
		expect(handler).not.toHaveBeenCalled();
		expect(
			JSON.stringify([...info.mock.calls, ...errorLog.mock.calls]),
		).not.toContain("private");
	});

	it("preserves an expired token rejection before querying the database", async () => {
		await expect(
			call(guarded, undefined, {
				context: context(
					{ sub: "user-1", exp: 1 },
					new Error("must not query"),
				),
			}),
		).rejects.toMatchObject({
			code: "UNAUTHORIZED",
			message: "Forwarded MCP user token is expired",
		});
		expect(handler).not.toHaveBeenCalled();
	});

	it("preserves explicit authorization errors from identity resolution", async () => {
		await expect(
			call(guarded, undefined, {
				context: context(
					{
						sub: "user-1",
						iss: "https://api.descope.com/project",
						exp: 4_000_000_000,
					},
					createError(ErrorCodes.FORBIDDEN, "Access denied"),
				),
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN", message: "Access denied" });
		expect(handler).not.toHaveBeenCalled();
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
	});
	const agenticIssuer =
		"https://api.descope.com/v1/apps/agentic/P2fictional/RSapp1";

	const principal = { sub: "U2fictionaluser", exp: 4_000_000_000 };
	const authenticatedContext = withTestAuth.handler(({ context }) => context);

	function forwardedContext(claims: Record<string, unknown>): BaseContext {
		return {
			url: new URL("https://api/rpc/user/getMine"),
			env: { ENVIRONMENT: "production", DESCOPE_PROJECT_ID: "P2fictional" },
			headers: new Headers({
				"X-Service-Binding": "true",
				"X-Tedix-Caller-Type": "mcp-edge-user",
				"X-Forwarded-Authorization": "Bearer " + jwt(claims),
			}),
			serviceBindingPrincipal: "mcp-edge",
			db: {},
		} as unknown as BaseContext;
	}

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
		const context = forwardedContext({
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
		"overlaps identity reads but requires both the organization and its membership: %j",
		async ({ organization, member }) => {
			const organizationId = "00000000-0000-4000-8000-000000000001";
			const subject = "U2fictionaluser";
			shareAuthMocks.resolvePrincipalIdentity.mockResolvedValue({
				principalId: "canonical-user",
			});
			personalAuthMocks.getMemberByUserId.mockReset().mockResolvedValue(
				member
					? {
							organizationId,
							descopeUserId: subject,
							userId: "canonical-user",
							kind: "human",
							status: "active",
							role: "owner",
						}
					: undefined,
			);
			const organizationRead = vi.fn(async () => {
				expect(personalAuthMocks.getMemberByUserId).toHaveBeenCalledWith(
					expect.anything(),
					organizationId,
					subject,
				);
				return organization
					? { id: organizationId, descopeTenantId: "org_fictional" }
					: undefined;
			});
			const context = forwardedContext({
				...principal,
				iss: userIssuer,
				email: "ada@example.test",
			});
			context.url = new URL(
				"https://api/rpc/osWorkspaces/outputs/setSheetRange",
			);
			context.headers.set("X-Tedix-Org-Id", organizationId);
			context.db = {
				query: { organizations: { findFirst: organizationRead } },
			} as BaseContext["db"];
			const child = withTestAuth.handler(() => "ok");
			const denied = withTestAuth
				.use(AUTHZ.platformAdmin)
				.handler(() => "unexpected");

			const handler = vi.fn(async ({ context }: { context: BaseContext }) => {
				expect(context).toMatchObject({ organizationId, userRole: "owner" });
				expect(context.user?.dct).toBe("org_fictional");
				await Promise.all([
					call(child, undefined, { context }),
					call(child, undefined, { context }),
				]);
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
			const guarded = withTestAuth.handler(handler);
			try {
				const pending = call(guarded, undefined, { context });
				if (organization && member) await expect(pending).resolves.toBe("ok");
				else
					await expect(pending).rejects.toMatchObject({
						code: "FORBIDDEN",
					});
				expect(organizationRead).toHaveBeenCalledTimes(1);
				expect(personalAuthMocks.getMemberByUserId).toHaveBeenCalledTimes(1);
				expect(handler).toHaveBeenCalledTimes(organization && member ? 1 : 0);
			} finally {
				personalAuthMocks.getMemberByUserId.mockReset();
			}
		},
	);

	it("resolves a same-project agentic user token to the canonical user", async () => {
		await expect(resolve({})).resolves.toMatchObject({
			authType: "user",
			userId: "canonical-user",
		});
	});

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
		{ scope: "mcp:work.read platform:admin" },
		{ scp: "mcp:work.read platform:admin" },
		{ scopes: ["mcp:work.read", "platform:admin"] },
		{
			scope: "mcp:work.read platform:admin",
			scp: "connections.admin",
			scopes: ["mcp:settings.admin"],
		},
	])(
		"limits all JWT claim forms to the consent ceiling: %j",
		async (claims) => {
			const context = await resolve(
				claims,
				"mcp:work.read connections.execute",
			);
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
		"distinguishes an empty ceiling from an absent ceiling: %j",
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
			memberIsActive = true,
			memberKind,
			reviewProject,
		}: {
			token?: string;
			memberIsActive?: boolean | null;
			memberKind?: BaseContext["userMembershipKind"];
			reviewProject?: BaseContext["agentReviewProject"];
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
			memberKind,
			memberRole: memberIsActive ? "owner" : null,
			memberPermissionOverrides: [],
			reviewProject,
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
				AGENT_REVIEW_PROJECT_ID: reviewProject?.id,
			},
			headers: new Headers({ Authorization: `Bearer ${token}` }),
			db: {},
		} as unknown as BaseContext;
		return call(guarded, undefined, { context });
	}

	it("binds a Descope session to persisted membership and keeps bootstrap separate", async () => {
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

	it("carries the live review policy from authentication into the request guard", async () => {
		const project = {
			id: "review-policy",
			orgId: "org-1",
			key: "REV",
			name: "Reviews",
			description: null,
			status: "active" as const,
			leadTediId: null,
			ownerUserId: null,
			objectiveId: null,
			targetDate: null,
			metadata: {},
			createdAt: "2026-11-10T00:00:00.000Z",
			updatedAt: null,
			archivedAt: null,
		};
		const reviewProject = { id: project.id, project };
		await authenticate({}, { memberKind: "human", reviewProject });
		expect(
			shareAuthMocks.resolveUserTenantIdentityContext,
		).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ reviewProjectId: project.id }),
		);
		expect(personalAuthMocks.getMemberByCanonicalUserId).not.toHaveBeenCalled();
	});

	it.each(["human", "external_agent"] as const)(
		"uses the live %s membership without a second membership read",
		async (memberKind) => {
			const context = await authenticate({}, { memberKind });
			expect(context.userMembershipKind).toBe(memberKind);
			expect(
				personalAuthMocks.getMemberByCanonicalUserId,
			).not.toHaveBeenCalled();
		},
	);

	it("recovers a transient tenant identity failure before invoking the handler", async () => {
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

	it("binds a freshly authenticated browser seat before invoking its handler", async () => {
		personalAuthMocks.getMemberByCanonicalUserId
			.mockResolvedValueOnce({
				id: "seat",
				userId: "canonical-user",
				organizationId: "org-1",
				kind: "browser_agent",
				status: "active",
				role: "member",
				name: "Juniper",
				representedUserId: "river",
			})
			.mockResolvedValueOnce({
				userId: "river",
				kind: "human",
				status: "active",
				name: "River",
			});
		const context = await authenticate(
			{
				roles: ["admin"],
				permissions: ["team:manage", "os:approve"],
			},
			{ memberKind: "browser_agent" },
		);
		expect(context?.browserAgentSeat).toMatchObject({
			userId: "canonical-user",
			displayName: "Juniper",
			representedUserId: "river",
		});
		expect(userHoldsPermission(context!, "os:approve")).toBe(false);
	});

	it("refuses a suspended browser seat during fresh authentication", async () => {
		personalAuthMocks.getMemberByCanonicalUserId.mockResolvedValueOnce({
			id: "seat",
			userId: "canonical-user",
			kind: "browser_agent",
			status: "deactivated",
			role: "member",
		});
		await expect(
			authenticate({
				roles: ["admin"],
			}),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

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
	])("rejects %s", async (_label, claims) => {
		await expect(authenticate(claims)).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		expect(
			shareAuthMocks.resolveUserTenantIdentityContext,
		).not.toHaveBeenCalled();
	});

	it("rejects an OAuth token even when the SDK rewrites the issuer", async () => {
		const token = jwt({
			iss: "https://api.descope.com/v1/apps/agentic/P2fictional/RSconnect",
			sub: "U2fictionaluser",
			exp: 4_000_000_000,
		});
		await expect(
			authenticate({ iss: "P2fictional" }, { token }),
		).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
	});
});

const mcpToolHeader = (toolId: string) =>
	new Headers({ "X-Tedix-Mcp-Tool-Id": toolId });

describe("MCP service-binding authorization delegation", () => {
	const toolId = "create_os_output";
	const headers = mcpToolHeader(toolId);

	it.each([{ tediId: "tedi-1" }, { externalAgentPrincipalId: "principal-1" }])(
		"accepts a bounded tool from a verified machine principal: %j",
		(principal) => {
			expect(resolveMcpServiceBindingAuthorization(headers, principal)).toEqual(
				{
					source: "mcp-tool",
					toolId,
				},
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
		"resolves credentials for a verified MCP human with %s",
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

	it("preserves direct platform-principal access at the credential guard", () => {
		expect(
			hasConnectionCredentialResolutionAuthority({
				authType: "apikey",
				headers: new Headers(),
				apiKey: {
					id: "key-1",
					name: "platform",
					organizationId: "org-1",
					scopes: ["platform:admin"],
				},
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
		"checks workload exchange authority for %s",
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
	afterEach(() => vi.restoreAllMocks());

	it("spans the fixed procedure name without recording the result", async () => {
		enteredSpans.length = 0;
		const result = await logProcedureCall({
			context,
			path: ["apps", "list"],
			next: async () => "private result",
		});

		expect(result).toBe("private result");
		expect(enteredSpans).toContainEqual({
			name: "tedix.api.orpc",
			attributes: { "tedix.orpc.procedure": "apps.list" },
		});
		expect(JSON.stringify(enteredSpans)).not.toContain("private result");
	});

	it("classifies a transient database failure as unavailable without exposing its query", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		await expect(
			logProcedureCall({
				context,
				path: ["externalAgentIdentity", "openSession"],
				next: async () => {
					throw new Error("secret SQL", {
						cause: new Error("D1_ERROR: Network connection lost"),
					});
				},
			}),
		).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: "Database temporarily unavailable; retry shortly",
		});
		expect(log.mock.calls[0]?.[1]).toMatchObject({
			name: "Error",
			errorMessage: "D1_ERROR; Network connection lost",
			code: "SERVICE_UNAVAILABLE",
		});
		expect(JSON.stringify(log.mock.calls)).not.toContain("secret SQL");
	});
	it("classifies a Postgres pool wait timeout as unavailable", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		await expect(
			logProcedureCall({
				context,
				path: ["billing", "getAgentUsage"],
				next: async () => {
					throw new Error("Failed query: select 1", {
						cause: new Error("timeout exceeded when trying to connect"),
					});
				},
			}),
		).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: "Database temporarily unavailable; retry shortly",
		});
	});
	it("samples successful procedure cost and logs every failure without SQL or payloads", async () => {
		vi.spyOn(Math, "random").mockReturnValue(0);
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
		const dbMetrics = {
			queries: 2,
			rowsRead: 7,
			rowsWritten: 0,
			withoutMeta: 0,
		};
		const measuredContext = { ...context, dbMetrics };
		await logProcedureCall({
			context: measuredContext,
			path: ["workInteractions", "listInbox"],
			next: async () => {
				dbMetrics.queries += 3;
				dbMetrics.rowsRead += 500;
				dbMetrics.withoutMeta++;
				return "private response";
			},
		});
		expect(log.mock.calls[0]?.[1]).toMatchObject({
			event: "tedix.api.procedure",
			procedure: "workInteractions.listInbox",
			status: "ok",
			d1Queries: 3,
			d1KnownRowsRead: 500,
			d1QueriesWithoutMeta: 1,
			sampleRate: 0.01,
		});
		await expect(
			logProcedureCall({
				context: measuredContext,
				path: ["workInteractions", "get"],
				next: async () => {
					throw createError(ErrorCodes.SERVICE_UNAVAILABLE, "private request");
				},
			}),
		).rejects.toThrow();
		expect(errorLog.mock.calls[0]?.[1]).toMatchObject({
			status: "error",
			code: "SERVICE_UNAVAILABLE",
			sampleRate: 1,
		});
		expect(JSON.stringify(log.mock.calls)).not.toContain("private response");
		expect(JSON.stringify(errorLog.mock.calls)).not.toContain(
			"private request",
		);
	});

	it("logs only the Work Item ID from a specification conflict request", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		await expect(
			logProcedureCall({
				context,
				path: ["workItems", "updateSpecification"],
				input: {
					id: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA",
					title: "private Work title",
				},
				next: async () => {
					throw createError(ErrorCodes.CONFLICT, "Work changed before update");
				},
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(warn.mock.calls[0]?.[1]).toMatchObject({
			code: "CONFLICT",
			workItemId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			conflict: "refused",
			update: "edit",
		});
		expect(JSON.stringify(warn.mock.calls)).not.toContain("private Work title");
	});

	it("never logs request payloads, tokens, messages, or validation values", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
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

		await expect(
			logProcedureCall({
				context,
				path: ["apps", "create"],
				next: async () => {
					throw error;
				},
			}),
		).rejects.toThrow(secret);

		const serializedLog = JSON.stringify(warn.mock.calls);
		expect(serializedLog).not.toContain(secret);
		expect(serializedLog).not.toContain("request payload contained");
		expect(serializedLog).toContain("credentials.token");
		expect(serializedLog).toContain("sha256");
	});

	it("redacts non-Error thrown values wholesale", async () => {
		const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
		const secret = "Bearer body-secret";

		await expect(
			logProcedureCall({
				context,
				path: ["apps", "sync"],
				next: async () => Promise.reject({ body: secret }),
			}),
		).rejects.toEqual({ body: secret });

		const serializedLog = JSON.stringify(errorLog.mock.calls);
		expect(serializedLog).not.toContain(secret);
		expect(serializedLog).toContain("thrownValueRedacted");
	});
});

describe("ErrorCodes stay oRPC standard codes", () => {
	// Under v1 this asserted the resolved HTTP status per code, read straight off
	// the thrown ORPCError. oRPC v2 removed both hooks: `ORPCError` no longer
	// carries `status` (the handler codec resolves it from the code) and neither
	// `COMMON_ORPC_ERROR_DEFS` nor `fallbackORPCErrorStatus` is exported any more.
	//
	// The invariant that matters is unchanged and still worth pinning: every value
	// must be a code oRPC recognises, because an unrecognised one silently
	// resolves to 500 no matter what a contract's `.errors()` map declares. The
	// recognised set is mirrored here from oRPC's own COMMON_ORPC_ERROR_DEFS.
	const ORPC_STANDARD_CODES = new Set([
		"BAD_REQUEST",
		"UNAUTHORIZED",
		"FORBIDDEN",
		"NOT_FOUND",
		"METHOD_NOT_SUPPORTED",
		"NOT_ACCEPTABLE",
		"TIMEOUT",
		"CONFLICT",
		"PRECONDITION_FAILED",
		"PAYLOAD_TOO_LARGE",
		"UNSUPPORTED_MEDIA_TYPE",
		"UNPROCESSABLE_CONTENT",
		"TOO_MANY_REQUESTS",
		"CLIENT_CLOSED_REQUEST",
		"INTERNAL_SERVER_ERROR",
		"NOT_IMPLEMENTED",
		"BAD_GATEWAY",
		"SERVICE_UNAVAILABLE",
		"GATEWAY_TIMEOUT",
	]);

	it("never lets a non-standard code into the table", () => {
		const nonStandard = Object.values(ErrorCodes).filter(
			(code) => !ORPC_STANDARD_CODES.has(code),
		);

		expect(nonStandard).toEqual([]);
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
	it("requires an OIDC user's scope and preserves Descope user behavior", async () => {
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

	it("requires exact scopes for direct tedi JWTs", () => {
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
		"enforces procedure authority for %s",
		async (_label, allowed, denied) => {
			await expect(read(allowed)).resolves.toBe("ok");
			await expect(read(denied)).rejects.toMatchObject(forbidden);
		},
	);

	it("accepts a binding carrying verified MCP tool delegation", async () => {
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

	it("accepts platform RBAC and AIH platform scope but rejects settings administration", async () => {
		const platform = testProcedure.use(AUTHZ.platformAdmin).handler(ok);
		const run = (user: Parameters<typeof userContext>[0]) =>
			call(platform, undefined, { context: userContext(user) as BaseContext });
		await expect(run({ roles: ["platform-admin"] })).resolves.toBe("ok");
		await expect(run({ scope: "platform:admin" })).resolves.toBe("ok");
		await expect(run({ scope: "mcp:settings.admin" })).rejects.toMatchObject(
			forbidden,
		);
	});

	it("uses only the target membership role under a cross-tenant override", async () => {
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

	const manageTeam = testProcedure
		.use(withPermission("team:manage"))
		.handler(ok);
	const changeTeam = (context: Partial<BaseContext>) =>
		call(manageTeam, undefined, { context: context as BaseContext });

	it("follows the live role across demotion and promotion on the same token", async () => {
		const token = userContext({
			permissions: ["team:manage"],
			roles: ["admin"],
		});
		await expect(changeTeam({ ...token, userRole: "admin" })).resolves.toBe(
			"ok",
		);
		await expect(
			changeTeam({ ...token, userRole: "member" }),
		).rejects.toMatchObject(forbidden);
		await expect(changeTeam({ ...token, userRole: "admin" })).resolves.toBe(
			"ok",
		);
	});

	it("bounds custom token permissions to the member tier once live membership exists", async () => {
		const customAdminClaim = userContext({
			permissions: ["team:manage"],
			roles: ["team-manager"],
		});
		await expect(
			changeTeam({ ...customAdminClaim, userRole: "member" }),
		).rejects.toMatchObject(forbidden);
		await expect(changeTeam(customAdminClaim)).resolves.toBe("ok");

		const author = testProcedure.use(withPermission("os:author")).handler(ok);
		const viewer = {
			...userContext({
				permissions: ["os:author"],
				roles: ["viewer", "author"],
			}),
			userRole: "viewer",
		};
		await expect(
			call(author, undefined, { context: viewer as BaseContext }),
		).resolves.toBe("ok");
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

		it("lets a human reach the identity-bound handler without token permissions", async () => {
			await expect(run(userContext())).resolves.toBe("user-1");
		});

		it.each(["work:steer", "mcp:work.write"])(
			"accepts a binding with %s",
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

	it("accepts the literal fleet scope on an API key", async () => {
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

it("skips output validation only for the wrapped procedure", async () => {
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

describe("forwarded user identity is the gateway's alone", () => {
	const handler = vi.fn(async () => "ok");
	const guarded = withTestAuth.handler(handler);
	const forged = `e30.${btoa(
		JSON.stringify({ sub: "U-victim", exp: 4_000_000_000 }),
	)}.made-up`;

	it("refuses the forwarded-user headers from any other internal caller", async () => {
		const context = {
			url: new URL("https://api/rpc/user/getMine"),
			env: { ENVIRONMENT: "production", DESCOPE_PROJECT_ID: "P2fictional" },
			headers: new Headers({
				"X-Service-Binding": "true",
				"X-Tedix-Caller-Type": "mcp-edge-user",
				"X-Forwarded-Authorization": `Bearer ${forged}`,
				"X-Tedix-Org-Id": "org_tedix",
			}),
			db: {},
		} as unknown as BaseContext;

		await expect(call(guarded, undefined, { context })).rejects.toMatchObject({
			code: "FORBIDDEN",
			message:
				"A forwarded user identity is accepted only from the MCP gateway",
		});
		expect(handler).not.toHaveBeenCalled();
		expect(context.user).toBeUndefined();
	});
});

describe("service bootstrap marker is not a global privilege", () => {
	const guarded = os
		.$context<BaseContext>()
		.use(withAuth)
		.handler(() => "ok");
	it.each([undefined, "mcp-edge"] as const)(
		"preserves non-tedi billing bootstrap with principal %s",
		async (principal) => {
			const context = {
				env: { ENVIRONMENT: "production" },
				db: {},
				url: new URL(
					"https://api.test/rpc/runtimeEntitlements/authorizeInference",
				),
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Org-Id": "system",
					"X-Tedix-Service-Principal": "mcp-edge",
				}),
				serviceBindingPrincipal: principal,
			} as BaseContext;
			const result = call(guarded, undefined, { context });
			await expect(result).resolves.toBe("ok");
		},
	);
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
	function context(
		principal = "mcp-edge",
		grant = true,
		scopes = "settings:write",
	) {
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
				...(grant ? { "X-Tedix-Approved-Tool-User": "approver" } : {}),
			}),
		} as unknown as BaseContext;
	}
	it.each(["owner", "admin"])(
		"carries the live %s role without changing the scope plane",
		async (role) => {
			personalAuthMocks.getMemberByUserId.mockResolvedValueOnce({
				role,
				status: "active",
			});
			const ctx = context();
			expect(await call(guarded, undefined, { context: ctx })).toEqual({
				role,
				approver: "approver",
				authType: "service-binding",
			});
			expect(ctx.user).toBeUndefined();
			personalAuthMocks.getMemberByUserId.mockResolvedValueOnce({
				role,
				status: "active",
			});
			await expect(
				call(guarded, undefined, {
					context: context("mcp-edge", true, "work:write"),
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		},
	);
	it.each(["member", "viewer"])(
		"rejects an approver with role %s",
		async (role) => {
			personalAuthMocks.getMemberByUserId.mockResolvedValueOnce({
				role,
				status: "active",
			});
			await expect(
				call(guarded, undefined, { context: context() }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		},
	);
	it("refuses a role grant from another service", async () => {
		await expect(
			call(guarded, undefined, { context: context("other-worker") }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("does not derive authority from an acting user alone", async () => {
		expect(
			await call(guarded, undefined, { context: context("mcp-edge", false) }),
		).toEqual({
			role: undefined,
			approver: undefined,
			authType: "service-binding",
		});
	});
});
