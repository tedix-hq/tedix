/**
 * Tedis Contract
 * oRPC contract for tedi instance management
 *
 * Used by: apps/os (unified control plane), tedi Workers
 */

import {
	DeletionInventoryOperationIdSchema,
	DeletionInventoryResultSchema,
} from "../schemas/deletion-inventory";
import { ConnectionCapabilitySchema } from "../schemas/connections";
import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";
import {
	AcknowledgeDependentsSchema,
	JsonValueSchema,
	PaginationMetaSchema,
	PaginationSchema,
	QueryBooleanSchema,
	SuccessResponseSchema,
} from "../schemas/common";
import { CronExecutionSchema } from "../schemas/cron-execution";
import {
	AddCustomDomainInputSchema,
	CreateTediInputSchema,
	CustomDomainSchema,
	TediIdParamSchema,
	TediModelPolicyResponseSchema,
	TediRepairResponseSchema,
	TediRotateAccessKeyResponseSchema,
	TediSchema,
	TediRosterSortSchema,
	TediStatusSchema,
	TediSyncConfigResponseSchema,
	UpdateTediGovernanceInputSchema,
	UpdateTediGovernanceResponseSchema,
	UpdateTediInputSchema,
} from "../schemas/tedi";
import {
	ListCallableTedisBySlugsInputSchema,
	ListCallableTedisBySlugsResponseSchema,
	ListTediRuntimeMetaBySlugsInputSchema,
	ListTediRuntimeMetaBySlugsResponseSchema,
} from "@tedix/api-contract/schemas/tedi-runtime-meta";
import {
	IngestRuntimeProjectionInputSchema,
	TediIngestProjectionResponseSchema,
	TediRuntimeProjectionResponseSchema,
} from "@tedix/api-contract/schemas/tedi-runtime-projection";
import { DelegationProfileSchema } from "./earned-delegation";
import { GrowthSnapshotMetricsSchema } from "./growth-snapshots";
import {
	PortableTediGitReadAccessInputSchema,
	PortableTediGitReadAccessOutputSchema,
	PortableTediImportBeginInputSchema,
	PortableTediImportBeginOutputSchema,
	PortableTediSnapshotPageInputSchema,
	PortableTediSnapshotPageOutputSchema,
} from "../schemas/portable-tedi";
import { createTedisDurableCodeProcedures } from "@tedix/api-contract/contracts/tedis-durable-code";
import { createTedisRuntimeInspectionProcedures } from "@tedix/api-contract/contracts/tedis-runtime-inspection";
import { createTedisChannelsSessionsProcedures } from "@tedix/api-contract/contracts/tedis-channels-sessions";
import { createTedisEmbeddedProcedures } from "@tedix/api-contract/contracts/tedis-embedded";
import { createTedisWidgetAccessProcedures } from "@tedix/api-contract/contracts/tedis-widget-access";

const TediOperationsObjectiveSchema = z.object({
	id: z.string(),
	status: z.string(),
	gateConfig: z.record(z.string(), JsonValueSchema).nullable(),
});

const TediOperationsRationaleSchema = z.object({
	id: z.string(),
	action: z.string(),
	category: z.string(),
	outcomeStatus: z.string(),
	createdAt: z.string(),
});

const TediOperationsPulseSchema = z.object({
	lastRationale: z
		.object({
			id: z.string(),
			action: z.string(),
			category: z.string(),
			confidence: z.number(),
			outcomeStatus: z.string(),
			createdAt: z.string(),
		})
		.nullable(),
	lastFactLearned: z
		.object({
			id: z.string(),
			summary: z.string().nullable(),
			factType: z.string(),
			confidence: z.number(),
			source: z.string().nullable(),
			createdAt: z.string().nullable(),
		})
		.nullable(),
	lastToolCall: z
		.object({
			toolName: z.string().nullable(),
			success: z.boolean().nullable(),
			createdAt: z.string(),
		})
		.nullable(),
	decisionsLast24h: z.number(),
	factsLearnedLast24h: z.number(),
});

export const TediOperationsSummarySchema = z.object({
	tediId: z.string(),
	delegationProfile: DelegationProfileSchema,
	pulse: TediOperationsPulseSchema,
	objectives: z.array(TediOperationsObjectiveSchema),
	growthMetrics: GrowthSnapshotMetricsSchema.nullable(),
	crons: z.array(CronExecutionSchema),
	recentRationales: z.array(TediOperationsRationaleSchema),
	muscleCount: z.number(),
	completedObjectives: z.number(),
	approvalFatigueSignal: z
		.object({
			type: z.string(),
			evidence: z.array(z.string()),
		})
		.nullable(),
});
export type TediOperationsSummary = z.infer<typeof TediOperationsSummarySchema>;

export const EmbeddedSessionFailureReasonSchema = z.enum([
	"capacity_unavailable",
	"workspace_unavailable",
	"worker_unavailable",
]);

export const TediSetupSchema = z.object({
	tediId: z.string(),
	observedAt: z.string(),
	items: z.array(
		z.object({
			id: z.string(),
			kind: z.enum(["tool", "connection", "human", "build"]),
			state: z.enum(["ready", "missing", "needs_you"]),
			actionable: z.boolean().optional(),
			label: z.string(),
			detail: z.string(),
			href: z.string().regex(/^\/(?!\/)/),
			capabilities: z.array(ConnectionCapabilitySchema).optional(),
		}),
	),
});
export type TediSetup = z.infer<typeof TediSetupSchema>;

export const tedisContract = oc
	.route({ tags: ["tedis"], prefix: "/tedis" })
	.errors({
		...baseErrors,
		SERVICE_UNAVAILABLE: {
			message: "Embedded Tedi session is temporarily unavailable",
			data: z
				.object({
					reason: EmbeddedSessionFailureReasonSchema,
					retryable: z.boolean(),
				})
				.optional()
				.describe(
					"Present for embedded-session availability failures; absent for legacy Tedi procedures that share this router-level error code.",
				),
		},
	})
	.router({
		getSetup: oc
			.route({
				method: "GET",
				summary: "Read a tedi's configuration-derived setup checklist",
				mcp: { scope: "mcp:tedis.read" },
			})
			.input(TediIdParamSchema)
			.output(TediSetupSchema),
		...createTedisDurableCodeProcedures(),
		// =====================================================================
		// CRUD
		// =====================================================================

		list: oc
			.route({
				tags: ["REST"],
				method: "GET",
				path: "" as `/${string}`,
				summary: "List tedis",
				description:
					"List the current organization's live tedis. Set includeRetired to list its retired tedis instead — deleting a tedi retires it rather than destroying it, so a retired worker's memory, rationale, skills, artifacts and growth history remain in the platform keyed by the id returned here. Retirement renames slug to free the name for a replacement worker; retiredSlug carries the name the worker answered to.",
				mcp: { scope: "mcp:tedis.read" },
			})
			.input(
				PaginationSchema.extend({
					/**
					 * `false` (default) lists live tedis; `true` lists ONLY retired
					 * ones. The two sets are disjoint so a retired worker can never be
					 * mistaken for an operating one in the default view.
					 */
					includeRetired: QueryBooleanSchema.optional().describe(
						"Lifecycle: absent/false lists the organization's live tedis; true lists ONLY its retired ones. The two sets are disjoint so a retired worker can never be mistaken for an operating one in the default view.",
					),
					search: z
						.string()
						.max(200)
						.optional()
						.describe("Only the first six search words are used."),
					status: TediStatusSchema.or(z.literal("unknown")).optional(),
					includePrimaryModel: QueryBooleanSchema.optional(),
					sort: TediRosterSortSchema.optional().describe(
						"Order of live tedis: name (display name, else name), status, or lastActivity (last activity, else last seen; tedis with neither come last). Absent keeps the slug order. Ignored with includeRetired.",
					),
					order: z
						.enum(["asc", "desc"])
						.optional()
						.describe("Direction for sort; defaults to asc."),
				}).optional(),
			)
			.output(
				z.object({
					data: z.array(TediSchema),
					pagination: PaginationMetaSchema,
				}),
			),

		listOperationsSummaries: oc
			.route({
				method: "GET",
				path: "/operations-summaries",
				summary: "List tedi operations summaries",
				description:
					"Returns one compact, org-scoped operations summary per visible tedi for administrative health and automation diagnostics.",
				mcp: { scope: "mcp:tedis.read" },
			})
			.input(
				z
					.strictObject({
						tediIds: z.array(z.uuid()).max(50).optional(),
					})
					.optional(),
			)
			.output(z.object({ data: z.array(TediOperationsSummarySchema) })),

		portableSnapshotPage: oc
			.route({
				method: "GET",
				path: "/portable-snapshot-page",
				summary: "Read one page of a tedi's portable cognitive snapshot",
				mcp: {
					tool: "get_portable_tedi_snapshot_page",
					renameFrom: "portable_snapshot_page",
					scope: "mcp:tedis.read",
				},
			})
			.input(PortableTediSnapshotPageInputSchema)
			.output(PortableTediSnapshotPageOutputSchema),

		portableGitReadAccess: oc
			.route({
				method: "POST",
				path: "/portable-git-read-access",
				summary:
					"Issue short-lived read access to the tedi's Artifacts Git repo",
				mcp: {
					tool: "issue_portable_git_read_access",
					renameFrom: "portable_git_read_access",
					scope: "mcp:tedis.write",
				},
			})
			.input(PortableTediGitReadAccessInputSchema)
			.output(PortableTediGitReadAccessOutputSchema),

		portableImportBegin: oc
			.route({
				method: "POST",
				path: "/portable-import-begin",
				summary: "Create a paused tedi for a validated portable import",
				mcp: {
					tool: "begin_portable_tedi_import",
					renameFrom: "portable_import_begin",
					scope: "mcp:tedis.write",
				},
			})
			.input(PortableTediImportBeginInputSchema)
			.output(PortableTediImportBeginOutputSchema),

		get: oc
			.route({
				tags: ["REST"],
				method: "GET",
				path: "/{tediId}",
				summary: "Get tedi",
				description: "Get one tedi in the caller's organization.",
			})
			.input(TediIdParamSchema)
			.output(TediSchema),

		listRuntimeMetaBySlugs: oc
			.route({
				method: "POST",
				path: "/runtime-meta-by-slugs",
				summary: "Resolve runtime metadata for a batch of tedi slugs",
				description:
					"Internal service-binding batched lookup used by the MCP aggregate edge to hydrate tediId + runtime kind from globally-unique slugs. Cross-org by design (slug is globally unique).",
				mcp: { retired: true, audience: "service", hidden: true },
			})
			.input(ListTediRuntimeMetaBySlugsInputSchema)
			.output(ListTediRuntimeMetaBySlugsResponseSchema),

		listCallableBySlugs: oc
			.route({
				method: "POST",
				path: "/callable-by-slugs",
				summary: "List the tedis a caller may reach directly",
				description:
					"Internal service-binding lookup used by the MCP gateway to mount a tedi that is not on the gateway's explicit list. Returns the active tedis of one organization, among the given slugs, that the caller may mount: organization tedis, and personal tedis owned by callerUserId.",
				mcp: { retired: true, audience: "service", hidden: true },
			})
			.input(ListCallableTedisBySlugsInputSchema)
			.output(ListCallableTedisBySlugsResponseSchema),

		create: oc
			.route({
				tags: ["REST"],
				method: "POST",
				path: "" as `/${string}`,
				summary: "Create tedi",
				description:
					"Create and provision a tedi in the caller's organization.",
				successStatus: 201,
				mcp: { scope: "mcp:tedis.write" },
			})
			.input(CreateTediInputSchema)
			.output(TediSchema),

		update: oc
			.route({
				tags: ["REST"],
				method: "PATCH",
				path: "/{tediId}",
				summary: "Update tedi",
				description:
					"Update the identity and governed configuration of an organization-owned tedi.",
				mcp: { scope: "mcp:tedis.write" },
			})
			.input(TediIdParamSchema.extend(UpdateTediInputSchema.shape))
			.output(TediSchema),

		delete: oc
			.route({
				tags: ["REST"],
				method: "DELETE",
				path: "/{tediId}",
				summary: "Delete (retire) tedi",
				description:
					"Retire an organization-owned tedi through the supported lifecycle path. The worker stops immediately — its Descope identity, FGA grants and AIH MCP server are purged, its runtime is archived, and its slug is freed for a replacement — but its row is retained, so its memory, rationale, skills, artifacts, growth history and audit trail are NOT destroyed. List them again with tedis.list?includeRetired=true. Destroying that cognitive state requires the platform-admin tedis.decommission hardPurge path. Retirement is refused while workspaces, projects, schedules or other rows still depend on the tedi; acknowledgeDependents confirms that list.",
				mcp: { scope: "mcp:tedis.admin" },
			})
			.input(
				TediIdParamSchema.extend({
					acknowledgeDependents: AcknowledgeDependentsSchema,
				}),
			)
			.output(SuccessResponseSchema),

		// =====================================================================
		// CUSTOM DOMAINS
		// =====================================================================

		listCustomDomains: oc
			.route({
				method: "GET",
				path: "/{tediId}/domains",
				summary: "List custom domains",
				mcp: { scope: "mcp:tedis.read" },
			})
			.input(z.strictObject(TediIdParamSchema.shape))
			.output(z.object({ data: z.array(CustomDomainSchema) })),

		addCustomDomain: oc
			.route({
				method: "POST",
				path: "/{tediId}/domains",
				summary: "Add custom domain",
				successStatus: 201,
				mcp: { scope: "mcp:tedis.write" },
			})
			.input(TediIdParamSchema.extend(AddCustomDomainInputSchema.shape))
			.output(CustomDomainSchema),

		removeCustomDomain: oc
			.route({
				method: "DELETE",
				path: "/{tediId}/domains/{domainId}",
				summary: "Remove custom domain",
				mcp: { tool: "remove_tedis_custom_domain", scope: "mcp:tedis.admin" },
			})
			.input(TediIdParamSchema.extend({ domainId: z.uuid() }))
			.output(SuccessResponseSchema),

		...createTedisRuntimeInspectionProcedures(),
		...createTedisChannelsSessionsProcedures(),
		...createTedisEmbeddedProcedures(),
		...createTedisWidgetAccessProcedures(),

		rotateAccessKey: oc
			.route({
				mcp: { nameScopes: { rotate_access_key: "mcp:tedis" } },
				method: "POST",
				path: "/{tediId}/auth/rotate-access-key",
				summary: "Rotate tedi Descope access key",
				description:
					"Issues a fresh Descope access key for the tedi, updates encrypted Tedix secrets, and refreshes runtime config so the MCP plugin can resume authenticated operation.",
			})
			.input(TediIdParamSchema)
			.output(TediRotateAccessKeyResponseSchema),

		// =====================================================================
		// CONFIG SYNC
		// =====================================================================

		syncConfig: oc
			.route({
				method: "POST",
				path: "/{tediId}/sync-config",

				summary: "Sync tedi runtime config",
				description:
					"Projects workspace files for preview and asks the runtime to refresh generated workspace, secret sidecar, and auth files.",
			})
			.input(TediIdParamSchema.extend({ force: z.boolean().optional() }))
			.output(TediSyncConfigResponseSchema),

		getModelPolicy: oc
			.route({
				method: "GET",
				path: "/{tediId}/model-policy",
				summary: "Get per-role model policy for a tedi",
				description:
					"Resolves the tedi's runtime_profile_id → runtime_profiles.config.modelPolicy so the runtime can select this role's model (kernel=cheap/fast, CTO=full-power, CFO=small). chatModelRef is the default surface; the optional cronModelRef/observerModelRef let scheduled and observer work run cheaper without touching interactive turns. null when unset (env default).",
				mcp: { scope: "mcp:tedis.read" },
			})
			.input(TediIdParamSchema)
			.output(TediModelPolicyResponseSchema),

		// =====================================================================
		// RUNTIME PROJECTION (Observed State + Usage Ledger)
		// =====================================================================

		getRuntimeProjection: oc
			.route({
				method: "GET",
				path: "/{tediId}/runtime-projection",
				summary: "Get latest runtime projection for a tedi",
				mcp: { scope: "mcp:tedis.read" },
			})
			.input(TediIdParamSchema)
			.output(TediRuntimeProjectionResponseSchema),

		ingestRuntimeProjection: oc
			.route({
				method: "POST",
				path: "/{tediId}/runtime-projection",
				summary: "Ingest runtime projection from tedi runtime/reconciler",
				mcp: { retired: true, audience: "service", hidden: true },
			})
			.input(IngestRuntimeProjectionInputSchema)
			.output(TediIngestProjectionResponseSchema),

		cleanupSnapshots: oc
			.route({
				method: "POST",
				path: "/cleanup-snapshots",
				summary: "Clean up old runtime snapshots",
				mcp: { retired: true, audience: "service", hidden: true },
			})
			.input(
				z.object({
					olderThanDays: z.number().int().min(1).max(90).default(7),
				}),
			)
			.output(
				z.object({
					ok: z.boolean(),
					deletedCount: z.number(),
				}),
			),

		// =====================================================================
		// SELF-HEALING
		// =====================================================================

		repair: oc
			.route({
				method: "POST",
				path: "/{tediId}/repair",
				summary: "Repair tedi by auto-generating missing required secrets",
				description:
					"Checks for required runtime secrets and auto-generates any that are missing. Optionally registers a per-tedi Descope AIH MCP server when registerDescopeAih is true.",
				mcp: { scope: "mcp:tedis.write" },
			})
			.input(
				TediIdParamSchema.extend({
					registerDescopeAih: z.boolean().optional().default(false),
				}),
			)
			.output(TediRepairResponseSchema),

		// =====================================================================
		// GOVERNANCE OVERRIDE
		// =====================================================================

		updateGovernance: oc
			.route({
				method: "POST",
				path: "/{tediId}/governance",
				summary: "Set or clear a per-tedi governance override",
				description:
					"Lets an authorized tenant tedi administrator flip an organization-owned tedi between gated and autonomous without mutating shared policy packs. " +
					"The override wins over the policy pack in `deriveRequiresApproval` on the next capability card assembly. " +
					"Pass `requiresApproval: null` to clear the override and revert to pack-derived governance. " +
					"The target is organization-scoped and every change writes an audited `tedi.governance.updated` event.",
				mcp: { scope: "mcp:tedis.write" },
			})
			.input(UpdateTediGovernanceInputSchema)
			.output(UpdateTediGovernanceResponseSchema),

		// =====================================================================
		// AGENT RUNTIME RECOVERY
		// =====================================================================

		rebind: oc
			.route({
				method: "POST",
				path: "/{tediId}/rebind",
				summary: "Rebind an Agent-runtime tedi to a fresh Durable Object name",
				description:
					"Recovers a wedged Agent-runtime tedi by repointing its `isolate_agent_id` to a brand-new name, which routes future requests to a pristine empty Durable Object. The previous DO's persisted native sessions, receipts, schedules and recovery state remain in that object and are not transferred. This explicitly redirects future requests; it does not recover native state from the previous object. Platform-admin / trusted-service-binding only.",
				mcp: { audience: "platform" },
			})
			.input(TediIdParamSchema)
			.output(
				z.object({
					ok: z.literal(true),
					isolateAgentId: z.string(),
					previous: z.string(),
				}),
			),

		// =====================================================================
		// DECOMMISSION / HARD-PURGE
		// =====================================================================

		inventoryDeletion: oc
			.route({
				method: "POST",
				path: "/{tediId}/deletion-inventory",

				summary: "Record a read-only tedi deletion inventory",
				mcp: {
					tool: "record_tedi_deletion_inventory",
					renameFrom: "inventory_tedis_deletion",
					audience: "platform",
				},
			})
			.input(
				TediIdParamSchema.extend({
					operationId: DeletionInventoryOperationIdSchema,
				}),
			)
			.output(DeletionInventoryResultSchema),

		decommission: oc
			.route({
				method: "POST",
				path: "/{tediId}/decommission",
				summary: "Decommission (and optionally hard-purge) a tedi",
				description:
					"Platform-admin staged teardown of a tedi, encapsulating the supported removal cascade. Stage 1 (always, reversible): set status='paused' + runtime_state='archived'. Stage 2 (stopSchedules, default true): invoke the isolate runtime admin dequeue with cancelSchedules so the Durable Object's self-perpetuating maintenance alarms actually stop (skipped when no runtime scheduler is present). Stage 3 (hardPurge, irreversible): requires confirmSlug to equal the tedi slug; deletes the D1 tedis row, the Descope identity, FGA grants, the AIH MCP server, and the exact org/tedi Cloudflare Agent Memory profile. The D1 delete is the ONLY path that destroys customer-owned cognitive state: FK ON DELETE CASCADE removes memory_facts (and memory_edges), tedi_expertise, knowledge_entries, skill_entries, skill_runs (and skill_run_artifacts), tedi_muscle_memory, tedi_rationale_records, tedi_artifacts, tedi_runtime_events, tedi_growth_snapshots, tedi_entrustment_grants, competency_observations, tedi_secrets, tedi_session_states and every other tediId-scoped child row. Ordinary DELETE /tedis/{tediId} does NOT do this — it retires the tedi and retains all of the above. Sub-cleanups with no programmatic path (R2 storage, artifacts repo) are NOT faked — they are returned in residualManualSteps with the scope each requires. Platform-admin / trusted-service-binding only; fail-closed.",
				mcp: { kind: "destructive", audience: "platform" },
			})
			.input(
				TediIdParamSchema.extend({
					stopSchedules: z.boolean().optional().default(true),
					hardPurge: z.boolean().optional().default(false),
					confirmSlug: z.string().optional(),
				}),
			)
			.output(
				z.object({
					ok: z.literal(true),
					tediId: z.string(),
					slug: z.string().nullable(),
					// Stage 1 — status='paused' + runtime_state='archived' applied.
					decommissioned: z.boolean(),
					// Stage 2 — isolate DO armed-schedule cancellation.
					schedulesStopped: z.object({
						attempted: z.boolean(),
						ok: z.boolean(),
						canceledScheduleIds: z.array(z.string()).optional(),
						detail: z.string().optional(),
					}),
					// Stage 3 — irreversible hard purge executed.
					purged: z.boolean(),
					// Sub-cleanups with a programmatic path that were attempted.
					programmaticCleanups: z.array(
						z.object({
							step: z.string(),
							ok: z.boolean(),
							detail: z.string().optional(),
						}),
					),
					// Sub-cleanups with NO programmatic path the operator must do by hand.
					residualManualSteps: z.array(
						z.object({
							step: z.string(),
							reason: z.string(),
							scope: z.string(),
						}),
					),
				}),
			),

		// =====================================================================
		// CODE MODE SESSION AUTHORIZATION
		// =====================================================================

		authorizeCodingSession: oc
			.route({
				method: "POST",
				path: "/{tediId}/codemode/authorize",
				summary: "Authorize a coding session for Code Mode execute",
				description:
					"Pre-authorizes a sessionKey so the tedi's `execute` tool will run code for requests carrying that key. Requires CODEMODE_EXECUTE_ENABLED=1 on the runtime Worker to take effect. Gate: platform principal or tedi owner. The sessionKey is the same session_id already tracked by the tedi DO.",
				mcp: { scope: "mcp:tedis.write" },
			})
			.input(
				TediIdParamSchema.extend({
					sessionKey: z
						.string()
						.min(1)
						.describe("Session key to authorize for execute access"),
					authorizedBy: z
						.string()
						.optional()
						.describe(
							"Deprecated and ignored. The audit log records the authenticated user or API key ID.",
						),
				}),
			)
			.output(
				z.object({
					ok: z.boolean(),
					error: z.string().optional(),
				}),
			),

		revokeCodingSession: oc
			.route({
				method: "POST",
				path: "/{tediId}/codemode/revoke",
				summary: "Revoke a coding session authorization",
				description:
					"Removes a sessionKey from the tedi DO's execute allowlist. Subsequent `execute` calls carrying that sessionKey will park rather than run. Gate: platform principal or tedi owner.",
				mcp: { scope: "mcp:tedis.admin" },
			})
			.input(
				TediIdParamSchema.extend({
					sessionKey: z.string().min(1).describe("Session key to revoke"),
				}),
			)
			.output(
				z.object({
					ok: z.boolean(),
					error: z.string().optional(),
				}),
			),
	});

export type TedisContract = typeof tedisContract;
