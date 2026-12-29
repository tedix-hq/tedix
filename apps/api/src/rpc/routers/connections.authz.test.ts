import { LOCAL_DEMO_PROJECT_ID } from "@tedix/auth/local-demo";
import * as providerEvents from "@tedix/db/queries/provider-events";
import * as appRecords from "@tedix/db/queries/app-records";
import * as audit from "@tedix/db/queries/audit/write";
import * as definitions from "@tedix/db/queries/control-plane/definitions";
import * as providerSettings from "@tedix/db/queries/organizations/provider-settings";
import * as organizations from "@tedix/db/queries/organizations/records";
import * as refusedAccounts from "@tedix/db/queries/refused-accounts";
import * as tedis from "@tedix/db/queries/tedi-reads";
import * as connectionProviders from "@tedix/db/queries/connection-providers";
import * as visibility from "@tedix/db/queries/visible-connection-providers";
import { createRouterClient } from "@orpc/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as instanceQueries from "@tedix/db/queries/connection-instances";
import * as connectionAuth from "@tedix/auth/connections";
import * as namedConnectionTokens from "@tedix/auth/named-connection-tokens";
import * as descopeManagement from "../../lib/descope-management";
import { bindTestContexts } from "../test-context";
import { connectionsContractRouter } from "./connections";
import * as tenantResolution from "./connections/connection-tenant-resolution";
import {
	adoptDefaultPersonalConnection,
	fetchNamedConnection,
} from "./connections/connection-candidates";

const TEDI_ID = "0b90b0e2-14da-4a34-bd35-a416ab604f25";

const { userContext, apiKeyContext } = bindTestContexts({
	url: "https://api.tedix.test/rpc/connections",
});

const connectionClient = (context: ReturnType<typeof userContext>) =>
	createRouterClient(connectionsContractRouter, { context });

afterEach(() => vi.restoreAllMocks());

describe("connections authorization-plane composition", () => {
	it.each([
		["getOrganizationById", "foreign-tenant", "missing-tenant"],
		["getOrganizationByDescopeId", "org_foreign", "org_missing"],
	] as const)(
		"hides missing and foreign tool gateway organizations resolved by %s",
		async (lookupName, foreignId, missingId) => {
			const foreignOrg = { id: "foreign-tenant" } as NonNullable<
				Awaited<ReturnType<typeof organizations.getOrganizationById>>
			>;
			vi.spyOn(organizations, lookupName).mockImplementation(async (_db, id) =>
				id === foreignId ? foreignOrg : undefined,
			);
			const client = connectionClient({
				...userContext({
					headers: {
						"X-Service-Binding": "true",
						"X-Tedix-Mcp-Tool-Id": "example_tool",
					},
				}),
				authType: "service-binding",
				user: undefined,
				tediId: TEDI_ID,
				tediScopes: ["connections.read"],
			});
			for (const organizationId of [missingId, foreignId]) {
				await expect(
					client.resolveToolGatewaySecret({
						organizationId,
						revisionId: "pinned-revision",
					}),
				).rejects.toMatchObject({
					code: "NOT_FOUND",
					message: "Organization not found",
				});
			}
		},
	);

	it("lists no connection providers in the local stack without a management key", async () => {
		const env = {
			ENVIRONMENT: "development",
			DESCOPE_PROJECT_ID: LOCAL_DEMO_PROJECT_ID,
		} as CloudflareEnv;
		const makeClient = (env: CloudflareEnv) =>
			connectionClient(userContext({ env, permissions: ["apps:read"] }));
		await expect(makeClient(env).listProviders({})).resolves.toEqual({
			data: [],
		});
		await expect(
			makeClient({ ...env, ENVIRONMENT: "production" }).listProviders({}),
		).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
	});

	const grantInput = {
		providerId: "example",
		policy: { mode: "all" },
	} as const;

	it.each([
		() => userContext({ permissions: ["apps:read"] }),
		() => apiKeyContext({ scopes: ["apps:write", "connections.execute"] }),
	])(
		"prevents a connection consumer from changing its own grants",
		async (makeContext) => {
			await expect(
				connectionClient(makeContext()).setConsumerGrants(grantInput),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		},
	);
	it.each([
		() => userContext({ permissions: ["integrations:manage"] }),
		() => apiKeyContext({ scopes: ["connections.admin"] }),
	])("allows connection administrators to set grants", async (makeContext) => {
		const write = vi
			.spyOn(providerSettings, "setConnectionConsumerGrants")
			.mockResolvedValue({ id: "org-1" });
		vi.spyOn(audit, "insertAuditEvent").mockResolvedValue("audit-1");
		await expect(
			connectionClient(makeContext()).setConsumerGrants(grantInput),
		).resolves.toEqual({ success: true });
		expect(write).toHaveBeenCalledWith(
			expect.anything(),
			"org-1",
			grantInput.providerId,
			grantInput.policy,
			undefined,
		);
	});
	it("rejects a foreign named connection before writing consumer grants", async () => {
		const lookup = vi
			.spyOn(instanceQueries, "getConnectionInstance")
			.mockResolvedValue(undefined);
		const write = vi.spyOn(providerSettings, "setConnectionConsumerGrants");
		const client = connectionClient(
			userContext({ permissions: ["integrations:manage"] }),
		);
		await expect(
			client.setConsumerGrants({
				...grantInput,
				connectionInstanceId: TEDI_ID,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(lookup).toHaveBeenCalledWith(
			expect.anything(),
			{ organizationId: "org-1" },
			TEDI_ID,
			grantInput.providerId,
		);
		expect(write).not.toHaveBeenCalled();
	});

	it("requires a human owner for named personal account lifecycle", async () => {
		const client = connectionClient(apiKeyContext({ scopes: ["apps:read"] }));
		await expect(
			client.createConnectionInstance({
				appId: "microsoft",
				label: "Business",
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});
	it("does not allow app-read users to bind a shared installed app", async () => {
		const client = connectionClient(
			userContext({ permissions: ["apps:read"] }),
		);
		await expect(
			client.bindConnectionInstance({
				appId: TEDI_ID,
				providerId: "microsoft",
				connectionInstanceId: TEDI_ID,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it.each([
		"createConnectionInstance",
		"renameConnectionInstance",
		"preparePersonalConnection",
	] as const)(
		"requires integration management for tenant %s",
		async (method) => {
			const client = connectionClient(
				userContext({ permissions: ["apps:read"] }),
			);
			const input = {
				id: TEDI_ID,
				appId: "microsoft",
				label: "Shared",
				scope: "tenant" as const,
				connectionInstanceId: TEDI_ID,
			};
			await expect(client[method](input)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		},
	);
	it.each([
		{
			scope: "tenant",
			permissions: ["apps:read", "integrations:manage"],
			owner: { organizationId: "org-1" },
		},
		{
			scope: undefined,
			permissions: ["apps:read"],
			owner: { userId: "user-1" },
		},
	] as const)(
		"refuses a foreign named account before OAuth (scope: $scope)",
		async ({ scope, permissions, owner }) => {
			const lookup = vi
				.spyOn(instanceQueries, "getConnectionInstance")
				.mockResolvedValue(undefined);
			const client = connectionClient(
				userContext({ permissions: [...permissions] }),
			);
			await expect(
				client.preparePersonalConnection({
					appId: "microsoft",
					connectionInstanceId: TEDI_ID,
					scope,
				}),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			expect(lookup).toHaveBeenCalledWith(
				expect.anything(),
				owner,
				TEDI_ID,
				"microsoft",
			);
		},
	);
	it.each([
		["user", "subject-a"],
		["tenant", "subject-a"],
		["user", undefined],
		["tenant", undefined],
	] as const)(
		"disconnects only the exact %s slot grant IDs with subject %s",
		async (scope, tokenSub) => {
			const instance = {
				id: TEDI_ID,
				ownerUserId: "user-1",
				organizationId: scope === "tenant" ? "org-1" : null,
				providerId: "microsoft",
				label: "Business",
				tokenIds: ["own-old", "own-current"],
				tokenSub: tokenSub ?? null,
				allowedResources: null,
				createdAt: "now",
				updatedAt: "now",
			};
			vi.spyOn(instanceQueries, "getConnectionInstance").mockResolvedValue(
				instance,
			);
			const disable = vi
				.spyOn(providerEvents, "disableProviderEventSubscriptionsByConnection")
				.mockResolvedValue([]);
			const clear = vi
				.spyOn(instanceQueries, "clearConnectionGrants")
				.mockResolvedValue([instance]);
			vi.spyOn(refusedAccounts, "clearRefusedAccounts").mockResolvedValue();
			vi.spyOn(
				namedConnectionTokens,
				scope === "user"
					? "fetchPersonalConnectionToken"
					: "fetchNamedTenantConnectionToken",
			)
				.mockResolvedValueOnce({
					id: "own-current",
					accessToken: "opaque",
					tokenSub,
					scopes: [],
				})
				.mockResolvedValueOnce({
					id: "own-unobserved-scope",
					accessToken: "opaque",
					tokenSub,
					scopes: [],
				})
				.mockResolvedValue(null);
			vi.spyOn(organizations, "getOrganizationById").mockResolvedValue({
				descopeTenantId: "org_descope_1",
			} as NonNullable<
				Awaited<ReturnType<typeof organizations.getOrganizationById>>
			>);
			const deleted: (string | null)[] = [];
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const request =
					input instanceof Request ? input : new Request(input, init);
				if (request.method === "DELETE") {
					expect(disable).toHaveBeenCalled();
					deleted.push(new URL(request.url).searchParams.get("id"));
				}
				return Response.json({});
			});
			const context = userContext({
				permissions: scope === "user" ? ["apps:read"] : ["integrations:manage"],
			});
			context.env = {
				DESCOPE_PROJECT_ID: "test-project",
				DESCOPE_MANAGEMENT_KEY: "test-key",
			} as CloudflareEnv;
			await expect(
				connectionClient(context).disconnectProvider({
					appId: "microsoft",
					tokenScope: scope,
					connectionInstanceId: TEDI_ID,
				}),
			).resolves.toMatchObject({ success: true });
			expect(deleted).toEqual([
				"own-old",
				"own-current",
				"own-unobserved-scope",
			]);
			const owner =
				scope === "user" ? { userId: "user-1" } : { organizationId: "org-1" };
			expect(disable).toHaveBeenCalledWith(context.db, owner, TEDI_ID);
			expect(clear).toHaveBeenCalledWith(context.db, owner, TEDI_ID);
		},
	);

	it.each([
		"discovery failure",
		"aggregate failure",
		"aggregate non-JSON",
		"discovery timeout",
		"success",
	])(
		"activates a tenant wrapper binding with strict cache receipts: %s",
		async (mode) => {
			vi.spyOn(instanceQueries, "getConnectionInstance").mockResolvedValue({
				id: TEDI_ID,
			} as NonNullable<
				Awaited<ReturnType<typeof instanceQueries.getConnectionInstance>>
			>);
			vi.spyOn(
				instanceQueries,
				"getOrganizationConnectionAllowedResources",
			).mockResolvedValue(null);
			vi.spyOn(appRecords, "getAppByIdForOrganization").mockResolvedValue({
				id: TEDI_ID,
				slug: "wrapper",
			} as NonNullable<
				Awaited<ReturnType<typeof appRecords.getAppByIdForOrganization>>
			>);
			vi.spyOn(appRecords, "getAppMetadataJson").mockReturnValue({
				mcpConfig: {
					connectionProviderId: "microsoft",
					aggregateApps: [{ slug: "base", connectionScope: "user" }],
				},
			});
			const save = vi
				.spyOn(appRecords, "updateAppMetadata")
				.mockResolvedValue(undefined);
			if (mode === "discovery timeout") {
				const realTimeout = AbortSignal.timeout.bind(AbortSignal);
				vi.spyOn(AbortSignal, "timeout").mockImplementation(() =>
					realTimeout(20),
				);
			}
			const requests: string[] = [];
			const context = userContext({
				permissions: ["apps:update", "integrations:manage"],
			});
			context.env = {
				MCP_SERVICE: {
					fetch: vi.fn(async (request: Request) => {
						requests.push(new URL(request.url).pathname);
						const isAggregate = request.url.endsWith("/purge-aggregate-cache");
						if (mode === "discovery timeout")
							return new Promise<Response>((_resolve, reject) => {
								request.signal.addEventListener(
									"abort",
									() => reject(request.signal.reason),
									{ once: true },
								);
							});
						if (mode === "aggregate non-JSON" && isAggregate)
							return new Response("<html>bad gateway</html>");
						return Response.json({
							ok:
								mode !==
								(isAggregate ? "aggregate failure" : "discovery failure"),
						});
					}),
				},
			} as unknown as CloudflareEnv;
			const call = connectionClient(context).bindConnectionInstance({
				appId: TEDI_ID,
				providerId: "microsoft",
				connectionInstanceId: TEDI_ID,
				scope: "tenant",
			});
			if (mode === "success")
				await expect(call).resolves.toEqual({ success: true });
			else
				await expect(call).rejects.toMatchObject({
					code: "SERVICE_UNAVAILABLE",
					message: expect.stringContaining("Account binding saved"),
				});
			expect(save).toHaveBeenCalledWith(
				context.db,
				TEDI_ID,
				expect.objectContaining({
					mcpConfig: expect.objectContaining({
						connectionScope: "tenant",
						connectionInstanceId: TEDI_ID,
					}),
				}),
			);
			expect(requests).toEqual(
				mode.startsWith("discovery")
					? ["/__internal/purge-discovery-cache"]
					: [
							"/__internal/purge-discovery-cache",
							"/__internal/purge-aggregate-cache",
						],
			);
		},
	);
	it("requires apps:read on both planes for public connection discovery", async () => {
		const userClient = connectionClient(userContext());
		const apiKeyClient = connectionClient(apiKeyContext());

		await expect(userClient.listProviders({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(apiKeyClient.getUserConnections({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it.each([
		["user", () => userContext({ permissions: ["apps:read"] })],
		["API key", () => apiKeyContext({ scopes: ["apps:read"] })],
	] as const)(
		"denies tedi connections and provider audit to a %s with only app-read access",
		async (_principal, makeContext) => {
			const client = connectionClient(makeContext());
			await expect(
				client.getTediConnections({ tediId: TEDI_ID }),
			).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			await expect(client.auditProviderSettings({})).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		},
	);

	it.each([
		{ organization: undefined, code: "NOT_FOUND" },
		{ organization: { id: "org-1", descopeTenantId: null }, code: "CONFLICT" },
	])(
		"reports $code for connection calls when the organization or tenant is missing",
		async ({ organization, code }) => {
			vi.spyOn(tedis, "getTediOrganizationId").mockResolvedValue("org-1");
			vi.spyOn(organizations, "getOrganizationById").mockResolvedValue(
				organization as Awaited<
					ReturnType<typeof organizations.getOrganizationById>
				>,
			);
			const client = connectionClient(
				userContext({
					permissions: ["tedis:read", "integrations:manage"],
				}),
			);
			await expect(
				client.getTediConnections({ tediId: TEDI_ID }),
			).rejects.toMatchObject({ code });
			await expect(
				client.storeApiKey({ providerId: "example", apiKey: "test-key" }),
			).rejects.toMatchObject({ code });
		},
	);

	it("fails and logs instead of dropping the tedi owner when its lookup rejects", async () => {
		vi.spyOn(tedis, "getTediOrganizationId").mockResolvedValue("org-1");
		vi.spyOn(organizations, "getOrganizationById").mockResolvedValue({
			id: "org-1",
			descopeTenantId: "tenant-1",
		} as never);
		vi.spyOn(tedis, "getTediByIdForOrganization").mockRejectedValue(
			new Error("D1_ERROR: database unavailable"),
		);
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const client = connectionClient(
			userContext({ permissions: ["tedis:read"] }),
		);
		await expect(
			client.getTediConnections({ tediId: TEDI_ID }),
		).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
		expect(log).toHaveBeenCalledWith(
			"[Connections] Tedi owner lookup failed",
			expect.objectContaining({ tediId: TEDI_ID }),
		);
	});

	it("reports a Descope outage as unavailable, not as no tedi connections", async () => {
		vi.spyOn(tenantResolution, "resolveTediTenantId").mockResolvedValue({
			organizationId: "org-1",
			descopeTenantId: "tenant-1",
		});
		vi.spyOn(tedis, "getTediByIdForOrganization").mockResolvedValue(undefined);
		vi.spyOn(descopeManagement, "getDescopeManagement").mockReturnValue({
			management: {
				outboundApplication: {
					loadAllApplications: async () => ({ ok: false }),
				},
			},
		} as never);
		const client = connectionClient(
			userContext({ permissions: ["tedis:read"] }),
		);
		await expect(
			client.getTediConnections({ tediId: TEDI_ID }),
		).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
	});

	it.each([
		["returns ok false", async () => ({ ok: false })],
		[
			"throws",
			async () => {
				throw new Error("descope down");
			},
		],
	])(
		"reports a Descope outage as unavailable, not as no user connections when the app list %s",
		async (_mode, loadAllApplications) => {
			vi.spyOn(organizations, "getOrganizationById").mockResolvedValue({
				id: "org-1",
				descopeTenantId: "tenant-1",
			} as never);
			vi.spyOn(
				connectionProviders,
				"listConnectionProviders",
			).mockResolvedValue([]);
			vi.spyOn(
				visibility,
				"readConnectionProviderVisibility",
			).mockResolvedValue(() => true);
			vi.spyOn(descopeManagement, "getDescopeManagement").mockReturnValue({
				management: { outboundApplication: { loadAllApplications } },
			} as never);
			vi.spyOn(console, "error").mockImplementation(() => {});
			const client = connectionClient(
				userContext({ permissions: ["apps:read"] }),
			);
			await expect(client.getUserConnections({})).rejects.toMatchObject({
				code: "SERVICE_UNAVAILABLE",
			});
		},
	);

	it("refuses to let an app-read member disconnect a tenant OAuth credential", async () => {
		const memberClient = connectionClient(
			userContext({ permissions: ["apps:read"] }),
		);
		await expect(
			memberClient.disconnectProvider({
				appId: "provider-1",
				tokenScope: "tenant",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("reserves raw provider tokens for platform-authorized principals", async () => {
		const userClient = connectionClient(
			userContext({
				permissions: ["apps:read", "integrations:manage"],
			}),
		);
		const apiKeyClient = connectionClient(
			apiKeyContext({ scopes: ["apps:read"] }),
		);

		await expect(
			userClient.fetchToken({ providerId: "provider-1" }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			apiKeyClient.fetchOrgToken({
				organizationId: "org-1",
				providerId: "provider-1",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			apiKeyClient.fetchTediToken({
				tediId: TEDI_ID,
				providerId: "provider-1",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("reports a conflict and logs the revision when the stored tool gateway policy is invalid", async () => {
		const organizationId = "org-1";
		const revisionId = "gateway-revision-1";
		vi.spyOn(organizations, "getOrganizationById").mockResolvedValue({
			id: organizationId,
		} as NonNullable<
			Awaited<ReturnType<typeof organizations.getOrganizationById>>
		>);
		vi.spyOn(definitions, "getPolicyPackById").mockResolvedValue({
			id: revisionId,
			organizationId,
			slug: "tool-gateway",
			scope: "organization",
			definition: { toolGateway: { version: 1 } },
		} as NonNullable<
			Awaited<ReturnType<typeof definitions.getPolicyPackById>>
		>);
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const client = connectionClient(apiKeyContext({ scopes: ["*"] }));
		await expect(
			client.resolveToolGatewaySecret({ organizationId, revisionId }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(log).toHaveBeenCalledWith(expect.any(String), { revisionId });
	});
});

// Native Descope account selectors remain authoritative when identity metadata is absent.
describe("named credential identity evidence", () => {
	it.each(["user", "tenant"] as const)(
		"requires activation for personal grants and pins late identity on the same %s grant",
		async (scope) => {
			const instance = {
				id: TEDI_ID,
				ownerUserId: "user-1",
				organizationId: scope === "tenant" ? "org-1" : null,
				providerId: "google-calendar",
				label: "Account",
				tokenIds: [] as string[],
				tokenSub: null as string | null,
				allowedResources: null,
				createdAt: "now",
				updatedAt: "now",
			};
			vi.spyOn(instanceQueries, "getConnectionInstance").mockResolvedValue(
				instance,
			);
			const record = vi
				.spyOn(instanceQueries, "recordConnectionGrant")
				.mockResolvedValue([instance]);
			const grant = { id: "native-grant", accessToken: "opaque", scopes: [] };
			const fetchToken = vi
				.spyOn(
					namedConnectionTokens,
					scope === "user"
						? "fetchPersonalConnectionToken"
						: "fetchNamedTenantConnectionToken",
				)
				.mockResolvedValue(grant);
			const owner =
				scope === "user"
					? { userId: "user-1" }
					: { organizationId: "org-1", tenantId: "org_descope_1" };
			const context = userContext({ permissions: ["integrations:manage"] });
			const readGrant = () =>
				fetchNamedConnection(context, owner, instance.providerId, instance.id);

			if (scope === "user") {
				await expect(readGrant()).resolves.toBeNull();
				expect(record).not.toHaveBeenCalled();
			} else {
				fetchToken.mockResolvedValueOnce({ ...grant, id: undefined });
				await expect(readGrant()).resolves.toBeNull();
				expect(record).not.toHaveBeenCalled();
				await expect(readGrant()).resolves.toMatchObject({ id: grant.id });
				expect(record).toHaveBeenCalledWith(
					context.db,
					expect.objectContaining({
						owner,
						providerId: instance.providerId,
						id: instance.id,
						tokenId: grant.id,
					}),
				);
			}

			instance.tokenIds = [grant.id];
			record.mockClear();
			await expect(readGrant()).resolves.toMatchObject({ id: grant.id });
			expect(record).not.toHaveBeenCalled();
			fetchToken.mockResolvedValue({ ...grant, tokenSub: "identity-a" });
			await readGrant();
			expect(record).toHaveBeenCalledWith(
				context.db,
				expect.objectContaining({ tokenId: grant.id, tokenSub: "identity-a" }),
			);
			record.mockResolvedValueOnce([]);
			await expect(readGrant()).rejects.toMatchObject({ code: "CONFLICT" });
			instance.tokenSub = "identity-a";
			for (const tokenSub of [undefined, "identity-b"]) {
				fetchToken.mockResolvedValue({ ...grant, tokenSub });
				await expect(readGrant()).rejects.toMatchObject({ code: "CONFLICT" });
			}
		},
	);
});

describe("adopted default personal account", () => {
	const instance = {
		id: TEDI_ID,
		ownerUserId: "user-1",
		organizationId: null as string | null,
		providerId: "google-gmail",
		label: "Default account",
		tokenIds: ["default-grant"],
		tokenSub: "identity-a" as string | null,
		allowedResources: null,
		createdAt: "now",
		updatedAt: "now",
	};
	function adoptedContext() {
		const context = userContext({ permissions: ["integrations:manage"] });
		context.env = {
			ENVIRONMENT: "test",
			DESCOPE_PROJECT_ID: "P-test",
			DESCOPE_MANAGEMENT_KEY: "K-test",
		} as unknown as CloudflareEnv;
		return context;
	}
	type DefaultToken = Awaited<
		ReturnType<typeof connectionAuth.fetchConnectionToken>
	>;
	function mockDefaultLogin(defaultToken: DefaultToken, slot = instance) {
		const lookup = vi
			.spyOn(instanceQueries, "getConnectionInstance")
			.mockResolvedValue(slot);
		const record = vi
			.spyOn(instanceQueries, "recordConnectionGrant")
			.mockResolvedValue([]);
		vi.spyOn(
			namedConnectionTokens,
			"fetchPersonalConnectionToken",
		).mockResolvedValue(null);
		const fetchDefault = vi
			.spyOn(connectionAuth, "fetchConnectionToken")
			.mockResolvedValue(defaultToken);
		return { lookup, record, fetchDefault };
	}
	const pinned = {
		id: "default-grant",
		accessToken: "opaque",
		tokenSub: "identity-a",
		scopes: ["gmail.readonly"],
	};

	const readPersonalGrant = () =>
		fetchNamedConnection(
			adoptedContext(),
			{ userId: "user-1" },
			instance.providerId,
			instance.id,
			["gmail.readonly"],
		);

	it("serves only the exact pinned default grant and never records a new one", async () => {
		const { record } = mockDefaultLogin(pinned);
		await expect(readPersonalGrant()).resolves.toMatchObject({ id: pinned.id });
		expect(record).not.toHaveBeenCalled();
	});

	it.each([
		["a reconnect minted a new grant", { ...pinned, id: "new-grant" }],
		["the provider identity changed", { ...pinned, tokenSub: "identity-b" }],
		["the identity is unverified", { ...pinned, tokenSub: undefined }],
		["the grant lacks a requested scope", { ...pinned, scopes: [] }],
		["no default login exists", null],
	] satisfies [string, DefaultToken][])(
		"fails closed when %s",
		async (_case, token) => {
			const { record } = mockDefaultLogin(token);
			await expect(readPersonalGrant()).resolves.toBeNull();
			expect(record).not.toHaveBeenCalled();
		},
	);

	it("never falls back to the default login for an unpinned slot or a tenant owner", async () => {
		const { lookup, fetchDefault } = mockDefaultLogin(pinned, {
			...instance,
			tokenIds: [],
			tokenSub: null,
		});
		await expect(readPersonalGrant()).resolves.toBeNull();

		lookup.mockResolvedValue({ ...instance, organizationId: "org-1" });
		vi.spyOn(
			namedConnectionTokens,
			"fetchNamedTenantConnectionToken",
		).mockResolvedValue(null);
		await expect(
			fetchNamedConnection(
				adoptedContext(),
				{ organizationId: "org-1", tenantId: "org_descope_1" },
				instance.providerId,
				instance.id,
			),
		).resolves.toBeNull();
		expect(fetchDefault).not.toHaveBeenCalled();
	});

	it("refuses to adopt a default login without a verified provider identity", async () => {
		vi.spyOn(connectionAuth, "fetchConnectionToken")
			.mockResolvedValueOnce({ id: "default-grant", accessToken: "opaque" })
			.mockImplementation(async (_management, providerId, userId) =>
				providerId === instance.providerId && userId === instance.ownerUserId
					? pinned
					: null,
			);
		const adopt = () =>
			adoptDefaultPersonalConnection(adoptedContext(), {
				userId: "user-1",
				providerId: instance.providerId,
			});
		await expect(adopt()).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(adopt()).resolves.toEqual({
			tokenId: pinned.id,
			tokenSub: pinned.tokenSub,
		});
	});
});
