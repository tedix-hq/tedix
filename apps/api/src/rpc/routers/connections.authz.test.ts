import { LOCAL_DEMO_PROJECT_ID } from "@tedix/auth/local-demo";
import * as providerEvents from "@tedix/db/queries/provider-events";
import * as appRecords from "@tedix/db/queries/app-records";
import * as audit from "@tedix/db/queries/audit";
import * as definitions from "@tedix/db/queries/control-plane/definitions";
import * as organizations from "@tedix/db/queries/organizations";
import * as tedis from "@tedix/db/queries/tedi-reads";
import * as connectionProviders from "@tedix/db/queries/connection-providers";
import { createRouterClient } from "@orpc/server";
import { describe, expect, it, vi } from "vite-plus/test";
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
			const lookup = vi
				.spyOn(organizations, lookupName)
				.mockImplementation(async (_db, id) =>
					id === foreignId ? foreignOrg : undefined,
				);
			try {
				const client = createRouterClient(connectionsContractRouter, {
					context: {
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
					},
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
			} finally {
				lookup.mockRestore();
			}
		},
	);

	it("lists no connection providers in the local stack without a management key", async () => {
		const env = {
			ENVIRONMENT: "development",
			DESCOPE_PROJECT_ID: LOCAL_DEMO_PROJECT_ID,
		} as CloudflareEnv;
		const makeClient = (environment: CloudflareEnv, permissions: string[]) =>
			createRouterClient(connectionsContractRouter, {
				context: userContext({ env: environment, permissions }),
			});
		await expect(
			makeClient(env, ["apps:read"]).listProviders({}),
		).resolves.toEqual({ data: [] });
		await expect(makeClient(env, []).listProviders({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			makeClient({ ...env, ENVIRONMENT: "production" }, [
				"apps:read",
			]).listProviders({}),
		).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
	});

	it.each([
		() => userContext({ permissions: ["apps:read"] }),
		() => apiKeyContext({ scopes: ["apps:write", "connections.execute"] }),
	])(
		"prevents a connection consumer from changing its own grants",
		async (makeContext) => {
			const client = createRouterClient(connectionsContractRouter, {
				context: makeContext(),
			});
			await expect(
				client.setConsumerGrants({
					providerId: "example",
					policy: { mode: "all" },
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		},
	);
	it.each([
		() => userContext({ permissions: ["integrations:manage"] }),
		() => apiKeyContext({ scopes: ["connections.admin"] }),
	])("allows connection administrators to set grants", async (makeContext) => {
		const write = vi
			.spyOn(organizations, "setConnectionConsumerGrants")
			.mockResolvedValue({ id: "org-1" });
		const auditWrite = vi
			.spyOn(audit, "insertAuditEvent")
			.mockResolvedValue("audit-1");
		try {
			const client = createRouterClient(connectionsContractRouter, {
				context: makeContext(),
			});
			await expect(
				client.setConsumerGrants({
					providerId: "example",
					policy: { mode: "all" },
				}),
			).resolves.toEqual({ success: true });
			expect(write).toHaveBeenCalledWith(
				expect.anything(),
				"org-1",
				"example",
				{ mode: "all" },
				undefined,
			);
		} finally {
			write.mockRestore();
			auditWrite.mockRestore();
		}
	});
	it("rejects a foreign named connection before writing consumer grants", async () => {
		const lookup = vi
			.spyOn(instanceQueries, "getConnectionInstance")
			.mockResolvedValue(undefined);
		const write = vi.spyOn(organizations, "setConnectionConsumerGrants");
		try {
			const client = createRouterClient(connectionsContractRouter, {
				context: userContext({ permissions: ["integrations:manage"] }),
			});
			await expect(
				client.setConsumerGrants({
					providerId: "example",
					connectionInstanceId: TEDI_ID,
					policy: { mode: "all" },
				}),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			expect(write).not.toHaveBeenCalled();
		} finally {
			lookup.mockRestore();
			write.mockRestore();
		}
	});

	it("requires a human owner for named personal account lifecycle", async () => {
		const client = createRouterClient(connectionsContractRouter, {
			context: apiKeyContext({ scopes: ["apps:read"] }),
		});
		await expect(
			client.createConnectionInstance({
				appId: "microsoft",
				label: "Business",
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});
	it("does not allow app-read users to bind a shared installed app", async () => {
		const client = createRouterClient(connectionsContractRouter, {
			context: userContext({ permissions: ["apps:read"] }),
		});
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
			const client = createRouterClient(connectionsContractRouter, {
				context: userContext({ permissions: ["apps:read"] }),
			});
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
	it("authorizes the exact organization before preparing a named account", async () => {
		const lookup = vi
			.spyOn(instanceQueries, "getConnectionInstance")
			.mockResolvedValue(undefined);
		try {
			const client = createRouterClient(connectionsContractRouter, {
				context: userContext({
					permissions: ["apps:read", "integrations:manage"],
				}),
			});
			await expect(
				client.preparePersonalConnection({
					appId: "microsoft",
					connectionInstanceId: TEDI_ID,
					scope: "tenant",
				}),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			expect(lookup).toHaveBeenCalledWith(
				expect.anything(),
				{ organizationId: "org-1" },
				TEDI_ID,
				"microsoft",
			);
		} finally {
			lookup.mockRestore();
		}
	});
	it("rejects foreign account slots before creating an OAuth handoff", async () => {
		const lookup = vi
			.spyOn(instanceQueries, "getConnectionInstance")
			.mockResolvedValue(undefined);
		try {
			const client = createRouterClient(connectionsContractRouter, {
				context: userContext({ permissions: ["apps:read"] }),
			});
			await expect(
				client.preparePersonalConnection({
					appId: "microsoft",
					connectionInstanceId: TEDI_ID,
				}),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			expect(lookup).toHaveBeenCalledWith(
				expect.anything(),
				{ userId: "user-1" },
				TEDI_ID,
				"microsoft",
			);
		} finally {
			lookup.mockRestore();
		}
	});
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
			const lookup = vi
				.spyOn(instanceQueries, "getConnectionInstance")
				.mockResolvedValue(instance);
			const disable = vi
				.spyOn(providerEvents, "disableProviderEventSubscriptionsByConnection")
				.mockResolvedValue([]);
			const clear = vi
				.spyOn(instanceQueries, "clearConnectionGrants")
				.mockResolvedValue([instance]);
			const fetchToken = vi
				.spyOn(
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
			const orgLookup = vi
				.spyOn(organizations, "getOrganizationById")
				.mockResolvedValue({ descopeTenantId: "org_descope_1" } as NonNullable<
					Awaited<ReturnType<typeof organizations.getOrganizationById>>
				>);
			const deleted: string[] = [];
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async (input, init) => {
					const request =
						input instanceof Request ? input : new Request(input, init);
					if (request.method === "DELETE") {
						expect(new URL(request.url).searchParams.has("id")).toBe(true);
						expect(disable).toHaveBeenCalledOnce();
						deleted.push(new URL(request.url).searchParams.get("id")!);
					}
					return Response.json({});
				});
			try {
				const context = userContext({
					permissions: ["apps:read", "integrations:manage"],
				});
				context.env = {
					DESCOPE_PROJECT_ID: "test-project",
					DESCOPE_MANAGEMENT_KEY: "test-key",
				} as CloudflareEnv;
				const client = createRouterClient(connectionsContractRouter, {
					context,
				});
				await expect(
					client.disconnectProvider({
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
				expect(disable).toHaveBeenCalledWith(
					context.db,
					scope === "user" ? { userId: "user-1" } : { organizationId: "org-1" },
					TEDI_ID,
				);
				expect(clear).toHaveBeenCalledWith(
					context.db,
					scope === "user" ? { userId: "user-1" } : { organizationId: "org-1" },
					TEDI_ID,
				);
			} finally {
				lookup.mockRestore();
				clear.mockRestore();
				disable.mockRestore();
				fetchToken.mockRestore();
				fetchSpy.mockRestore();
				orgLookup.mockRestore();
			}
		},
	);

	it.each([
		"discovery failure",
		"aggregate failure",
		"discovery rejects",
		"aggregate non-JSON",
		"discovery timeout",
		"aggregate timeout",
		"success",
	])(
		"activates a tenant wrapper binding with strict cache receipts: %s",
		async (mode) => {
			const lookup = vi
				.spyOn(instanceQueries, "getConnectionInstance")
				.mockResolvedValue({ id: TEDI_ID } as NonNullable<
					Awaited<ReturnType<typeof instanceQueries.getConnectionInstance>>
				>);
			const resources = vi
				.spyOn(instanceQueries, "getOrganizationConnectionAllowedResources")
				.mockResolvedValue(null);
			const appLookup = vi
				.spyOn(appRecords, "getAppByIdForOrganization")
				.mockResolvedValue({ id: TEDI_ID, slug: "wrapper" } as NonNullable<
					Awaited<ReturnType<typeof appRecords.getAppByIdForOrganization>>
				>);
			const metadata = vi
				.spyOn(appRecords, "getAppMetadataJson")
				.mockReturnValue({
					mcpConfig: {
						connectionProviderId: "microsoft",
						aggregateApps: [{ slug: "base", connectionScope: "user" }],
					},
				});
			const save = vi
				.spyOn(appRecords, "updateAppMetadata")
				.mockResolvedValue(undefined);
			const isTimeout = mode.endsWith(" timeout");
			const realTimeout = AbortSignal.timeout.bind(AbortSignal);
			const timeout = isTimeout
				? vi
						.spyOn(AbortSignal, "timeout")
						.mockImplementation(() => realTimeout(20))
				: undefined;
			const requests: string[] = [];
			const context = userContext({
				permissions: ["apps:update", "integrations:manage"],
			});
			context.env = {
				MCP_SERVICE: {
					fetch: vi.fn(async (request: Request) => {
						requests.push(request.url);
						if (mode === "discovery rejects") throw new Error("network down");
						const isAggregate = request.url.endsWith("/purge-aggregate-cache");
						if (
							mode === (isAggregate ? "aggregate timeout" : "discovery timeout")
						)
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
								mode === "success" ||
								mode === "aggregate non-JSON" ||
								(!isAggregate &&
									(mode === "aggregate failure" ||
										mode === "aggregate timeout")),
						});
					}),
				},
			} as unknown as CloudflareEnv;
			try {
				const client = createRouterClient(connectionsContractRouter, {
					context,
				});
				const call = client.bindConnectionInstance({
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
						message:
							"Account binding saved; gateway refresh failed. Retry before using the app.",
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
					mode === "discovery failure" ||
						mode === "discovery rejects" ||
						mode === "discovery timeout"
						? ["https://internal/__internal/purge-discovery-cache"]
						: [
								"https://internal/__internal/purge-discovery-cache",
								"https://internal/__internal/purge-aggregate-cache",
							],
				);
				if (timeout)
					expect(timeout.mock.calls).toEqual(requests.map(() => [10_000]));
			} finally {
				timeout?.mockRestore();
				resources.mockRestore();
				lookup.mockRestore();
				appLookup.mockRestore();
				metadata.mockRestore();
				save.mockRestore();
			}
		},
	);
	it("requires apps:read on both planes for public connection discovery", async () => {
		const userClient = createRouterClient(connectionsContractRouter, {
			context: userContext({ permissions: [] }),
		});
		const apiKeyClient = createRouterClient(connectionsContractRouter, {
			context: apiKeyContext({ scopes: [] }),
		});

		await expect(userClient.listProviders({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(apiKeyClient.getUserConnections({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("does not treat ordinary app-read authority as tedi-read authority", async () => {
		const userClient = createRouterClient(connectionsContractRouter, {
			context: userContext({ permissions: ["apps:read"] }),
		});
		const apiKeyClient = createRouterClient(connectionsContractRouter, {
			context: apiKeyContext({ scopes: ["apps:read"] }),
		});

		await expect(
			userClient.getTediConnections({ tediId: TEDI_ID }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			apiKeyClient.getTediConnections({ tediId: TEDI_ID }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it.each([
		{ organization: undefined, code: "NOT_FOUND" },
		{ organization: { id: "org-1", descopeTenantId: null }, code: "CONFLICT" },
	])(
		"reports $code for connection calls when the organization or tenant is missing",
		async ({ organization, code }) => {
			const orgLookup = vi
				.spyOn(tedis, "getTediOrganizationId")
				.mockResolvedValue("org-1");
			const org = vi
				.spyOn(organizations, "getOrganizationById")
				.mockResolvedValue(
					organization as Awaited<
						ReturnType<typeof organizations.getOrganizationById>
					>,
				);
			try {
				const client = createRouterClient(connectionsContractRouter, {
					context: userContext({
						permissions: ["tedis:read", "integrations:manage"],
					}),
				});
				const missingTenantMessage =
					"Organization does not have a Descope tenant configured";
				await expect(
					client.getTediConnections({ tediId: TEDI_ID }),
				).rejects.toMatchObject({
					code,
					message: organization
						? missingTenantMessage
						: "Organization org-1 not found for tedi",
				});
				await expect(
					client.storeApiKey({ providerId: "example", apiKey: "test-key" }),
				).rejects.toMatchObject({
					code,
					message: missingTenantMessage,
				});
			} finally {
				orgLookup.mockRestore();
				org.mockRestore();
			}
		},
	);

	it("fails and logs instead of dropping the tedi owner when its lookup rejects", async () => {
		const orgLookup = vi
			.spyOn(tedis, "getTediOrganizationId")
			.mockResolvedValue("org-1");
		const org = vi
			.spyOn(organizations, "getOrganizationById")
			.mockResolvedValue({ id: "org-1", descopeTenantId: "tenant-1" } as never);
		const owner = vi
			.spyOn(tedis, "getTediByIdForOrganization")
			.mockRejectedValue(new Error("D1_ERROR: database unavailable"));
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const client = createRouterClient(connectionsContractRouter, {
				context: userContext({ permissions: ["tedis:read"] }),
			});
			await expect(
				client.getTediConnections({ tediId: TEDI_ID }),
			).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
			expect(log).toHaveBeenCalledWith(
				"[Connections] Tedi owner lookup failed",
				expect.objectContaining({ tediId: TEDI_ID }),
			);
		} finally {
			orgLookup.mockRestore();
			org.mockRestore();
			owner.mockRestore();
			log.mockRestore();
		}
	});

	it("reports a Descope outage as unavailable, not as no tedi connections", async () => {
		const tenant = vi
			.spyOn(tenantResolution, "resolveTediTenantId")
			.mockResolvedValue({
				organizationId: "org-1",
				descopeTenantId: "tenant-1",
			});
		const tedi = vi
			.spyOn(tedis, "getTediByIdForOrganization")
			.mockResolvedValue(undefined);
		const management = vi
			.spyOn(descopeManagement, "getDescopeManagement")
			.mockReturnValue({
				management: {
					outboundApplication: {
						loadAllApplications: async () => ({ ok: false }),
					},
				},
			} as never);
		try {
			const client = createRouterClient(connectionsContractRouter, {
				context: userContext({ permissions: ["tedis:read"] }),
			});
			await expect(
				client.getTediConnections({ tediId: TEDI_ID }),
			).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		} finally {
			tenant.mockRestore();
			tedi.mockRestore();
			management.mockRestore();
		}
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
			const org = vi
				.spyOn(organizations, "getOrganizationById")
				.mockResolvedValue({
					id: "org-1",
					descopeTenantId: "tenant-1",
				} as never);
			const providers = vi
				.spyOn(connectionProviders, "listConnectionProviders")
				.mockResolvedValue([]);
			const management = vi
				.spyOn(descopeManagement, "getDescopeManagement")
				.mockReturnValue({
					management: { outboundApplication: { loadAllApplications } },
				} as never);
			const log = vi.spyOn(console, "error").mockImplementation(() => {});
			try {
				const client = createRouterClient(connectionsContractRouter, {
					context: userContext({ permissions: ["apps:read"] }),
				});
				await expect(client.getUserConnections({})).rejects.toMatchObject({
					code: "SERVICE_UNAVAILABLE",
				});
			} finally {
				org.mockRestore();
				providers.mockRestore();
				management.mockRestore();
				log.mockRestore();
			}
		},
	);

	it("allows a member to manage only their own OAuth credential", async () => {
		const memberClient = createRouterClient(connectionsContractRouter, {
			context: userContext({ permissions: ["apps:read"] }),
		});

		// The test context has no Descope management key, so reaching the
		// handler fails internally after authorization. That is intentional: it
		// proves the member crossed the personal-credential guard without giving
		// the test a real credential store.
		await expect(
			memberClient.disconnectProvider({
				appId: "provider-1",
				tokenScope: "user",
			}),
		).rejects.not.toMatchObject({ code: "FORBIDDEN" });

		await expect(
			memberClient.disconnectProvider({
				appId: "provider-1",
				tokenScope: "tenant",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("reserves raw provider tokens for platform-authorized principals", async () => {
		const userClient = createRouterClient(connectionsContractRouter, {
			context: userContext({
				permissions: ["apps:read", "integrations:manage"],
			}),
		});
		const apiKeyClient = createRouterClient(connectionsContractRouter, {
			context: apiKeyContext({ scopes: ["apps:read"] }),
		});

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
		const org = vi
			.spyOn(organizations, "getOrganizationById")
			.mockResolvedValue({
				id: organizationId,
			} as NonNullable<
				Awaited<ReturnType<typeof organizations.getOrganizationById>>
			>);
		const pack = vi.spyOn(definitions, "getPolicyPackById").mockResolvedValue({
			id: revisionId,
			organizationId,
			slug: "tool-gateway",
			scope: "organization",
			definition: { toolGateway: { version: 1 } },
		} as NonNullable<
			Awaited<ReturnType<typeof definitions.getPolicyPackById>>
		>);
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const client = createRouterClient(connectionsContractRouter, {
				context: apiKeyContext({ scopes: ["*"] }),
			});
			await expect(
				client.resolveToolGatewaySecret({ organizationId, revisionId }),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(log).toHaveBeenCalledWith(expect.any(String), { revisionId });
		} finally {
			org.mockRestore();
			pack.mockRestore();
			log.mockRestore();
		}
	});

	it("reserves the project-wide provider audit for platform authority", async () => {
		const userClient = createRouterClient(connectionsContractRouter, {
			context: userContext({ permissions: ["apps:read"] }),
		});
		const apiKeyClient = createRouterClient(connectionsContractRouter, {
			context: apiKeyContext({ scopes: ["apps:read"] }),
		});

		await expect(userClient.auditProviderSettings({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(apiKeyClient.auditProviderSettings({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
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
			const lookup = vi
				.spyOn(instanceQueries, "getConnectionInstance")
				.mockResolvedValue(instance);
			const record = vi
				.spyOn(instanceQueries, "recordConnectionGrant")
				.mockResolvedValue([instance]);
			const fetch = vi
				.spyOn(
					namedConnectionTokens,
					scope === "user"
						? "fetchPersonalConnectionToken"
						: "fetchNamedTenantConnectionToken",
				)
				.mockResolvedValue({
					id: "native-grant",
					accessToken: "opaque",
					scopes: [],
				});
			const owner =
				scope === "user"
					? { userId: "user-1" }
					: { organizationId: "org-1", tenantId: "org_descope_1" };
			const context = userContext({ permissions: ["integrations:manage"] });
			try {
				fetch.mockResolvedValueOnce({ accessToken: "opaque", scopes: [] });
				await expect(
					fetchNamedConnection(context, owner, "google-calendar", TEDI_ID),
				).resolves.toBeNull();
				expect(record).not.toHaveBeenCalled();

				if (scope === "user") {
					expect(
						await fetchNamedConnection(
							context,
							owner,
							"google-calendar",
							TEDI_ID,
						),
					).toBeNull();
					expect(record).not.toHaveBeenCalled();
				} else {
					expect(
						await fetchNamedConnection(
							context,
							owner,
							"google-calendar",
							TEDI_ID,
						),
					).toMatchObject({ id: "native-grant" });
					expect(record).toHaveBeenCalledWith(
						context.db,
						expect.objectContaining({
							owner,
							providerId: "google-calendar",
							id: TEDI_ID,
							tokenId: "native-grant",
							tokenSub: undefined,
						}),
					);
				}
				instance.tokenIds = ["native-grant"];
				record.mockClear();
				await fetchNamedConnection(context, owner, "google-calendar", TEDI_ID);
				expect(record).not.toHaveBeenCalled();
				fetch.mockResolvedValue({
					id: "native-grant",
					accessToken: "opaque",
					tokenSub: "identity-a",
					scopes: [],
				});
				await fetchNamedConnection(context, owner, "google-calendar", TEDI_ID);
				expect(record).toHaveBeenCalledWith(
					context.db,
					expect.objectContaining({
						tokenId: "native-grant",
						tokenSub: "identity-a",
					}),
				);
				record.mockResolvedValue([]);
				await expect(
					fetchNamedConnection(context, owner, "google-calendar", TEDI_ID),
				).rejects.toMatchObject({ code: "CONFLICT" });
				instance.tokenSub = "identity-a";
				for (const tokenSub of [undefined, "identity-b"]) {
					fetch.mockResolvedValue({
						id: "native-grant",
						accessToken: "opaque",
						tokenSub,
						scopes: [],
					});
					await expect(
						fetchNamedConnection(context, owner, "google-calendar", TEDI_ID),
					).rejects.toMatchObject({ code: "CONFLICT" });
				}
			} finally {
				lookup.mockRestore();
				record.mockRestore();
				fetch.mockRestore();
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
	function mocks(defaultToken: DefaultToken, slot = instance) {
		return [
			vi
				.spyOn(instanceQueries, "getConnectionInstance")
				.mockResolvedValue(slot),
			vi.spyOn(instanceQueries, "recordConnectionGrant").mockResolvedValue([]),
			vi
				.spyOn(namedConnectionTokens, "fetchPersonalConnectionToken")
				.mockResolvedValue(null),
			vi
				.spyOn(connectionAuth, "fetchConnectionToken")
				.mockResolvedValue(defaultToken),
		] as const;
	}
	const pinned = {
		id: "default-grant",
		accessToken: "opaque",
		tokenSub: "identity-a",
		scopes: ["gmail.readonly"],
	};

	it("serves only the exact pinned default grant and never records a new one", async () => {
		const spies = mocks(pinned);
		try {
			expect(
				await fetchNamedConnection(
					adoptedContext(),
					{ userId: "user-1" },
					"google-gmail",
					TEDI_ID,
					["gmail.readonly"],
				),
			).toMatchObject({ id: "default-grant" });
			expect(spies[1]).not.toHaveBeenCalled();
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});

	it.each([
		["a reconnect minted a new grant", { ...pinned, id: "new-grant" }],
		["the provider identity changed", { ...pinned, tokenSub: "identity-b" }],
		["the identity is unverified", { ...pinned, tokenSub: undefined }],
		["the grant lacks a requested scope", { ...pinned, scopes: [] }],
		["no default login exists", null],
	] as const)("fails closed when %s", async (_case, token) => {
		const spies = mocks(token as DefaultToken);
		try {
			expect(
				await fetchNamedConnection(
					adoptedContext(),
					{ userId: "user-1" },
					"google-gmail",
					TEDI_ID,
					["gmail.readonly"],
				),
			).toBeNull();
			expect(spies[1]).not.toHaveBeenCalled();
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});

	it("never falls back to the default login for an unpinned slot or a tenant owner", async () => {
		const spies = mocks(pinned, { ...instance, tokenIds: [], tokenSub: null });
		const tenant = vi
			.spyOn(namedConnectionTokens, "fetchNamedTenantConnectionToken")
			.mockResolvedValue(null);
		try {
			expect(
				await fetchNamedConnection(
					adoptedContext(),
					{ userId: "user-1" },
					"google-gmail",
					TEDI_ID,
				),
			).toBeNull();
			spies[0].mockResolvedValue({ ...instance, organizationId: "org-1" });
			expect(
				await fetchNamedConnection(
					adoptedContext(),
					{ organizationId: "org-1", tenantId: "org_descope_1" },
					"google-gmail",
					TEDI_ID,
				),
			).toBeNull();
			expect(spies[3]).not.toHaveBeenCalled();
		} finally {
			for (const spy of spies) spy.mockRestore();
			tenant.mockRestore();
		}
	});

	it("refuses to adopt a default login without a verified provider identity", async () => {
		const fetch = vi
			.spyOn(connectionAuth, "fetchConnectionToken")
			.mockResolvedValue({ id: "default-grant", accessToken: "opaque" });
		try {
			await expect(
				adoptDefaultPersonalConnection(adoptedContext(), {
					userId: "user-1",
					providerId: "google-gmail",
				}),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			fetch.mockResolvedValue(pinned);
			expect(
				await adoptDefaultPersonalConnection(adoptedContext(), {
					userId: "user-1",
					providerId: "google-gmail",
				}),
			).toEqual({ tokenId: "default-grant", tokenSub: "identity-a" });
			expect(fetch).toHaveBeenLastCalledWith(
				expect.anything(),
				"google-gmail",
				"user-1",
			);
		} finally {
			fetch.mockRestore();
		}
	});
});
