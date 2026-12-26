import {
	EmbeddedModelSelectionSchema,
	EmbeddedTediSelectionSchema,
} from "../schemas/embedded-widget-access";
import { HostDelegationSchema } from "../schemas/host-delegation";
import {
	EmbeddedContactProfilePatchSchema,
	EmbeddedContactIdentitySchema,
	EmbeddedContactUserSchema,
	EmbeddedContactCompanySchema,
} from "../schemas/embedded-contact";
import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { TediIdParamSchema } from "../schemas/tedi";
import { PortableWebMcpProfileSchema } from "../schemas/portable-webmcp";
import { CapabilitySchema } from "./capabilities";
import {
	ConversationCapabilityReplayNameSchema,
	ConversationCapabilitySchema,
	ConversationArtifactPinSchema,
} from "../schemas/kernel-conversations";

export const EmbeddedConversationCapabilityTargetSchema =
	TediIdParamSchema.extend({
		conversationId: z.string().regex(/^embed:[A-Za-z0-9_-]{32}$/),
	});

export function createTedisEmbeddedProcedures() {
	return {
		createEmbeddedSession: oc
			.route({
				method: "POST",
				path: "/{tediId}/embedded-sessions",
				summary: "Create a short-lived embedded Tedi session",
				description:
					"Exchanges a trusted host-server identity for a browser-safe, origin-bound Tedi conversation capability.",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.write" },
			})
			.input(
				TediIdParamSchema.extend({
					allowedOrigin: z
						.url()
						.refine(
							(value) => URL.canParse(value) && new URL(value).origin === value,
							{
								message: "allowedOrigin must be an origin without a path",
							},
						),
					conversationId: z.uuid(),
					hostOrganizationId: z.string().trim().min(1).max(200),
					hostOrganizationLabel: z
						.string()
						.trim()
						.min(1)
						.max(300)
						.optional()
						.describe(
							"Optional host display label; identity remains bound by hostOrganizationId when the host has no organization name.",
						),
					hostRole: z
						.string()
						.trim()
						.min(1)
						.max(200)
						.optional()
						.describe(
							"Optional host role label for conversation context; it grants no Tedix authority.",
						),
					hostTenantArgument: z
						.string()
						.regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/)
						.optional()
						.describe(
							"Host API argument that must be forced to hostOrganizationId for embedded tool calls. When present, arbitrary Code Mode is disabled for this browser session.",
						),
					hostTenantNamespace: z
						.string()
						.regex(/^[a-z][a-z0-9_]{1,127}$/)
						.optional()
						.describe(
							"MCP namespace whose calls receive the forced host tenant argument. Required together with hostTenantArgument.",
						),
					surface: z
						.enum(["os", "host"])
						.optional()
						.describe(
							"Which product surface opened this session. Defaults to host; the first-party console passes os, which selects the latency-oriented quick-chat model instead of the tedi's full chat model.",
						),
					portableRouteAssertion: z
						.object({
							routeId: z.string().regex(/^[a-z][a-z0-9_-]{0,79}$/),
							pathname: z.string().startsWith("/").max(500),
							routeKey: z.string().trim().min(1).max(120),
						})
						.strict()
						.optional()
						.describe(
							"First-party OS route request. The API admits only its canonical untargeted route and signs one route's callables.",
						),
					hostUserId: z.string().trim().min(1).max(200),
					hostUserLabel: z
						.string()
						.trim()
						.min(1)
						.max(300)
						.optional()
						.describe(
							"Optional host display name or email; identity remains bound by hostUserId when the host has no label.",
						),
					hostConversationContext: z
						.object({
							kind: z.string().regex(/^[a-z][a-z0-9_]{1,63}$/),
							reference: z.string().trim().min(1).max(200),
							label: z
								.string()
								.trim()
								.min(1)
								.max(300)
								.optional()
								.describe(
									"Optional host-owned display label; the stable reference remains the signed identity of this context.",
								),
						})
						.optional()
						.describe(
							"A host-prepared conversation reference signed into the browser capability. It provides context only and grants no host-tool authority.",
						),
				}).refine(
					(input) =>
						Boolean(input.hostTenantArgument) ===
						Boolean(input.hostTenantNamespace),
					{
						message:
							"hostTenantArgument and hostTenantNamespace must be provided together",
					},
				),
			)
			.output(
				z.object({
					tediSelection: EmbeddedTediSelectionSchema.optional().describe(
						"Returned for OS widget sessions; direct non-OS sessions have no configurable picker roster.",
					),
					modelSelection: EmbeddedModelSelectionSchema.optional().describe(
						"The models this session may route a turn at, projected from the one model catalog scoped to the tedi. Returned for OS widget sessions; a third-party widget keeps its tedi's configured model and gets no picker. Advisory for the UI only — the runtime edge re-validates every chosen ref.",
					),
					token: z.string().min(1),
					expiresAt: z.number().int().positive(),
					actorCacheKey: z.string().min(1),
					sessionKey: z.string().min(1),
					streamUrl: z.url(),
					hostRole: z
						.string()
						.trim()
						.min(1)
						.max(200)
						.optional()
						.describe(
							"Signed host role returned when supplied; absent for hosts that do not provide role context.",
						),
					webMcpProfile: PortableWebMcpProfileSchema.optional().describe(
						"Provider-managed portable route tools; absent when no profile is published.",
					),
					portableRoute: z
						.object({
							id: z.string(),
							pathname: z.string(),
							routeKey: z
								.string()
								.optional()
								.describe(
									"Absent for legacy signed routes without a route key.",
								),
							bindings: z.record(
								z.string(),
								z.record(
									z.string(),
									z.union([z.string(), z.number(), z.boolean()]),
								),
							),
						})
						.optional()
						.describe(
							"Absent when the embedded session has no admitted route.",
						),
				}),
			),

		authorizeOsPortableCall: oc
			.route({
				method: "POST",
				path: "/embedded-sessions/portable-call/authorize",

				summary: "Verify one first-party portable route call",
				mcp: { audience: "platform" },
			})
			.input(
				z
					.object({
						token: z.string().min(1).max(24000),
						routeId: z.string().regex(/^[a-z][a-z0-9_-]{0,79}$/),
						callable: z
							.string()
							.regex(/^[a-z][a-z0-9_]{1,127}\.[a-z][a-z0-9_]{1,127}$/),
						args: z.record(z.string(), z.unknown()),
						origin: z.url(),
						refererPathname: z.string().startsWith("/").max(500),
					})
					.strict(),
			)
			.output(z.object({ authorized: z.literal(true) })),

		listEmbeddedConversationCapabilities: oc
			.route({
				method: "GET",
				path: "/{tediId}/embedded-conversations/{conversationId}/capabilities",
				summary: "List embedded conversation capabilities",
				description:
					"Internal signed-session projection. Named capabilities are context only and grant no execution authority.",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.read" },
			})
			.input(EmbeddedConversationCapabilityTargetSchema.strict())
			.output(
				z.object({
					attached: z.array(ConversationCapabilitySchema),
					available: z.array(
						CapabilitySchema.pick({ id: true, name: true, slug: true }),
					),
					authority: z.literal("context_only"),
				}),
			),

		attachEmbeddedConversationCapability: oc
			.route({
				method: "POST",
				path: "/{tediId}/embedded-conversations/{conversationId}/capabilities",
				summary: "Attach an embedded conversation capability",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.write" },
			})
			.input(
				EmbeddedConversationCapabilityTargetSchema.extend({
					capabilityId: z.uuid(),
					replayName: ConversationCapabilityReplayNameSchema,
					hostUserId: z.string().trim().min(1).max(200),
				}),
			)
			.output(z.object({ capability: ConversationCapabilitySchema })),

		detachEmbeddedConversationCapability: oc
			.route({
				method: "DELETE",
				path: "/{tediId}/embedded-conversations/{conversationId}/capabilities/{referenceId}",
				summary: "Detach an embedded conversation capability",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.admin" },
			})
			.input(
				EmbeddedConversationCapabilityTargetSchema.extend({
					referenceId: z.uuid(),
					hostUserId: z.string().trim().min(1).max(200),
				}),
			)
			.output(z.object({ detached: z.literal(true), referenceId: z.uuid() })),

		listEmbeddedConversationArtifactPins: oc
			.route({
				method: "GET",
				path: "/{tediId}/embedded-conversations/{conversationId}/artifact-pins",
				summary: "List embedded conversation artifact pins",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.read" },
			})
			.input(EmbeddedConversationCapabilityTargetSchema.strict())
			.output(z.object({ pins: z.array(ConversationArtifactPinSchema) })),

		attachEmbeddedConversationArtifactPin: oc
			.route({
				method: "POST",
				path: "/{tediId}/embedded-conversations/{conversationId}/artifact-pins",
				summary: "Pin an embedded artifact revision",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.write" },
			})
			.input(
				EmbeddedConversationCapabilityTargetSchema.extend({
					artifactId: z.string().min(1).max(200),
					replayName: ConversationCapabilityReplayNameSchema,
					hostUserId: z.string().trim().min(1).max(200),
				}),
			)
			.output(z.object({ pin: ConversationArtifactPinSchema })),

		detachEmbeddedConversationArtifactPin: oc
			.route({
				method: "DELETE",
				path: "/{tediId}/embedded-conversations/{conversationId}/artifact-pins/{pinId}",
				summary: "Detach an embedded artifact revision pin",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.admin" },
			})
			.input(
				EmbeddedConversationCapabilityTargetSchema.extend({
					pinId: z.uuid(),
					hostUserId: z.string().trim().min(1).max(200),
				}),
			)
			.output(z.object({ detached: z.literal(true), pinId: z.uuid() })),

		identifyEmbeddedProviderContact: oc
			.route({
				method: "POST",
				path: "/embedded-installations/identify",
				summary: "Identify a host-authenticated embedded contact",
				description:
					"Updates durable profiles without starting a session, checking audience, or consuming inference capacity. Uses only the authenticated provider key's existing installation.",
				mcp: { hidden: true, retired: true, audience: "platform" },
			})
			.input(
				z.strictObject({
					externalTenantId: z.string().trim().min(1).max(200),
					hostUserId: z.string().trim().min(1).max(200),
					hostRole: z
						.string()
						.trim()
						.min(1)
						.max(200)
						.nullable()
						.optional()
						.describe(
							"Host-facing label only; omit to preserve, null clears. Grants no permissions.",
						),
					profile: EmbeddedContactProfilePatchSchema,
				}),
			)
			.output(EmbeddedContactIdentitySchema),
		listWidgetContacts: oc
			.route({
				method: "GET",
				path: "/embedded-contacts",
				summary: "Search the provider's durable contact directory",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.read" },
			})
			.input(
				z
					.object({
						kind: z.enum(["people", "companies"]),
						search: z
							.string()
							.trim()
							.max(300)
							.optional()
							.describe("Search canonical names, email or host IDs."),
						installationId: z
							.uuid()
							.optional()
							.describe("Restrict to one provider-owned business."),
						hostUserIds: z
							.array(z.string().trim().min(1).max(200))
							.max(100)
							.optional()
							.describe(
								"Resolve selected people IDs within one installation; requires people kind and installationId.",
							),
						offset: z.number().int().nonnegative().max(1000000).default(0),
						limit: z.number().int().min(1).max(100).default(50),
					})
					.strict()
					.refine(
						(value) =>
							!value.hostUserIds ||
							(value.kind === "people" && !!value.installationId),
						"Selected IDs require a business and people kind",
					),
			)
			.output(
				z.object({
					people: z.array(EmbeddedContactUserSchema),
					companies: z
						.array(EmbeddedContactCompanySchema)
						.describe(
							"Company pages, or companies associated with the current people page.",
						),
					total: z.number().int().nonnegative(),
					nextOffset: z
						.number()
						.int()
						.nullable()
						.describe(
							"Null when the current page reaches the end of the directory results.",
						),
				}),
			),
		getWidgetContact: oc
			.route({
				method: "GET",
				path: "/embedded-contacts/{installationId}",
				summary: "Read one provider-owned company and optional person",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.read" },
			})
			.input(
				z.object({
					installationId: z.uuid(),
					hostUserId: z
						.string()
						.trim()
						.min(1)
						.max(200)
						.optional()
						.describe("Omit for company details only."),
				}),
			)
			.output(
				z.object({
					company: EmbeddedContactCompanySchema,
					user: EmbeddedContactUserSchema.nullable().describe(
						"Null for a company-only request that omits hostUserId.",
					),
				}),
			),

		getEmbeddedProviderAvailability: oc
			.route({
				method: "POST",
				path: "/embedded-installations/availability",
				summary:
					"Check provider widget availability for an authenticated host user",
				mcp: { hidden: true, retired: true, audience: "platform" },
			})
			.input(
				z.object({
					externalTenantId: z.string().trim().min(1).max(200),
					hostUserId: z.string().trim().min(1).max(200),
				}),
			)
			.output(
				z.object({
					enabled: z.boolean(),
					unavailable: z
						.literal(true)
						.optional()
						.describe(
							"Present when API-key identity could not be checked; enabled is false.",
						),
				}),
			),

		resolveEmbeddedHostDelegation: oc
			.route({
				method: "POST",
				path: "/internal/embedded-host-delegation",

				summary: "Resolve verified embedded provider delegation",
				mcp: { audience: "platform" },
			})
			.input(
				z.object({
					token: z.string().min(1).max(24000),
					tediId: z.uuid(),
					organizationId: z.uuid(),
					sourceAppId: z.uuid(),
					callable: z.string().min(3).max(260),
					audience: HostDelegationSchema.shape.audience,
				}),
			)
			.output(
				HostDelegationSchema.extend({
					providerOrganizationId: z.uuid(),
					connectionProviderId: z.string().min(1),
					connectionScopes: z.array(z.string()),
					authHeader: z.string().min(1),
					authTemplate: z.string().min(1),
					authEncoding: z
						.literal("base64")
						.optional()
						.describe(
							"Omitted when the source credential profile uses the token without encoding.",
						),
				}),
			),
		createEmbeddedProviderSession: oc
			.route({
				method: "POST",
				path: "/embedded-installations/session",
				summary:
					"Exchange a provider installation for an embedded Tedi session",
				description:
					"Uses the authenticated provider organization and API key plus its external tenant id to resolve the customer organization, Workspace, Tedi, origin, and forced tool constraint. A requested tedi must belong to the configured installation allowlist.",
				mcp: { hidden: true, retired: true, audience: "platform" },
			})
			.input(
				z.object({
					externalTenantId: z.string().trim().min(1).max(200),
					hostDelegation: HostDelegationSchema.optional().describe(
						"Omitted when the host does not delegate access to a provider API.",
					),
					conversationId: z.uuid(),
					selectedTediId: z
						.uuid()
						.optional()
						.describe(
							"Omit to use the installation configured default; an explicit requested worker must belong to its permitted roster.",
						),
					portableRouteAssertion: z
						.object({
							routeId: z.string().regex(/^[a-z][a-z0-9_-]{0,79}$/),
							pathname: z
								.string()
								.startsWith("/")
								.max(500)
								.refine(
									(value) => !value.startsWith("//") && !value.includes("?"),
								),
							routeKey: z
								.string()
								.trim()
								.min(1)
								.max(120)
								.optional()
								.describe("Omitted for pathname-only routes."),
							params: z
								.record(
									z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/),
									z.union([
										z.string().max(200),
										z.number().finite(),
										z.boolean(),
									]),
								)
								.refine((value) => Object.keys(value).length <= 24)
								.optional()
								.describe(
									"Omitted when this route has no host-authenticated context parameters.",
								),
							entity: z
								.object({
									type: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/),
									id: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/),
								})
								.strict()
								.optional()
								.describe(
									"Omitted when the authenticated route does not identify one entity.",
								),
						})
						.strict()
						.optional()
						.describe(
							"Route and target derived by the authenticated provider server from its own session and router; never forward browser-supplied route authority.",
						),
					hostOrganizationLabel: z
						.string()
						.trim()
						.min(1)
						.max(300)
						.optional()
						.describe(
							"Optional display label supplied by the host; authorization uses the installed external tenant id instead.",
						),
					hostRole: z
						.string()
						.trim()
						.min(1)
						.max(200)
						.optional()
						.describe(
							"Optional host-facing role label for personalization; it does not grant Tedix permissions.",
						),
					hostUserId: z.string().trim().min(1).max(200),
					hostUserLabel: z
						.string()
						.trim()
						.min(1)
						.max(300)
						.optional()
						.describe(
							"Optional human-readable host user label; the stable host user id remains authoritative.",
						),
				}),
			)
			.output(
				z.object({
					installationId: z.uuid(),
					tediSelection: EmbeddedTediSelectionSchema,
					analyticsEnabled: z.boolean(),
					workspaceId: z.uuid(),
					token: z.string().min(1),
					expiresAt: z.number().int().positive(),
					actorCacheKey: z.string().min(1),
					sessionKey: z.string().min(1),
					streamUrl: z.url(),
					hostRole: z
						.string()
						.trim()
						.min(1)
						.max(200)
						.optional()
						.describe(
							"Signed host role returned when supplied; absent for hosts that do not provide role context.",
						),
					webMcpProfile: PortableWebMcpProfileSchema.optional().describe(
						"Provider-managed portable route tools; absent when no profile is published.",
					),
					portableRoute: z
						.object({
							id: z.string(),
							pathname: z.string(),
							routeKey: z
								.string()
								.optional()
								.describe("Absent for pathname-only routes."),
							params: z
								.record(
									z.string(),
									z.union([z.string(), z.number(), z.boolean()]),
								)
								.optional()
								.describe(
									"Absent when the signed route has no context parameters.",
								),
							entity: z
								.object({ type: z.string(), id: z.string() })
								.optional()
								.describe("Absent when the signed route has no entity target."),
							bindings: z.record(
								z.string(),
								z.record(
									z.string(),
									z.union([z.string(), z.number(), z.boolean()]),
								),
							),
						})
						.optional()
						.describe(
							"Provider-server asserted page route and target signed into this session.",
						),
				}),
			),
	};
}
