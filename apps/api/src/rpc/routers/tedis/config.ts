import {
	getModelCatalogConfig,
	getOrganizationChatModelPreferences,
} from "@tedix/db/queries/model-catalog";
import {
	PLATFORM_DEFAULT_MODEL_REF,
	findCatalogEntry,
	type ModelCatalogEntry,
} from "@tedix/api-contract/schemas/model-catalog";
/**
 * Tedis Router — Config sync, runtime projection
 */

import {
	getPolicyPackById,
	getRuntimeProfileById,
	getWorkspaceTemplateSetById,
} from "@tedix/db/queries/control-plane/definitions";
import { getCompiledPatterns } from "@tedix/db/queries/memory-graph/optimization-signals";
import {
	createRuntimeSnapshot,
	createUsageEvents,
	getLatestRuntimeSnapshot,
	listUsageEvents,
} from "@tedix/db/queries/tedi-runtime-records";
import {
	listCallableTedisBySlugs,
	listTediRuntimeMetaBySlugs,
} from "@tedix/db/queries/tedi-slug-lookups";
import { updateTediHeartbeat } from "@tedix/db/queries/tedis";
import { ModelGenerationPolicySchema } from "@tedix/api-contract/schemas/model-generation";
import { resolveWorkspaceFiles } from "@tedix/context-core/tedi-workspace";
import {
	chatModelRefFromRuntimeOverrides,
	ownDefaultRuntimeRef,
	tediPrimaryModel,
	tediProfileModelPolicy,
} from "../../../lib/tedi-model-overrides";
import {
	AUTHZ,
	authedTedisOs,
	requireTediAccess,
	tedisOs,
	withServiceAuth,
} from "./helpers";

// =============================================================================
// CONFIG SYNC
// =============================================================================

export const syncConfig = authedTedisOs.syncConfig
	.use(AUTHZ.tedisAppsWrite)
	.handler(async ({ input, context }) => {
		const tedi = await requireTediAccess(context, input.tediId);

		// Fetch control-plane FKs for workspace projection.
		const [runtimeProfile, policyPack, templateSet, compiledPatterns] =
			await Promise.all([
				tedi.runtimeProfileId
					? getRuntimeProfileById(context.db, tedi.runtimeProfileId)
					: null,
				tedi.policyPackId
					? getPolicyPackById(context.db, tedi.policyPackId)
					: null,
				tedi.workspaceTemplateSetId
					? getWorkspaceTemplateSetById(context.db, tedi.workspaceTemplateSetId)
					: null,
				getCompiledPatterns(
					context.db,
					{ organizationId: tedi.organizationId },
					tedi.id,
				),
			]);

		const resolved = resolveWorkspaceFiles(
			tedi,
			templateSet?.templates ?? null,
			policyPack?.definition ?? null,
			compiledPatterns.length > 0 ? compiledPatterns : null,
			null, // expertise — not fetched in API config sync
			runtimeProfile?.config?.evolutionStrategy ?? null,
		);
		const workspaceFiles = {
			"SOUL.md": resolved.workspaceFiles["SOUL.md"] ?? "",
			"IDENTITY.md": resolved.workspaceFiles["IDENTITY.md"] ?? "",
			"USER.md": resolved.workspaceFiles["USER.md"] ?? "",
			"AGENTS.md": resolved.workspaceFiles["AGENTS.md"] ?? "",
			"TOOLS.md": resolved.workspaceFiles["TOOLS.md"] ?? "",
			"MEMORY.md": resolved.workspaceFiles["MEMORY.md"] ?? "",
			"HEARTBEAT.md": resolved.platformFiles["HEARTBEAT.md"] ?? "",
		};

		console.log(
			`[Tedis] Workspace config generated for: ${tedi.name} (${input.tediId})`,
		);

		return {
			success: true,
			message: `Workspace config generated for ${tedi.name}: ${Object.keys(workspaceFiles).length} files`,
			workspaceFiles,
		};
	});

// =============================================================================
// MODEL POLICY (per-role chat model selection)
// =============================================================================

/** Only published catalog refs can steer the runtime. */
function policyRefOrNull(
	value: unknown,
	catalog: readonly ModelCatalogEntry[],
): string | null {
	return typeof value === "string" && findCatalogEntry(value, catalog)
		? value
		: null;
}

/**
 * Resolve a tedi's per-role model policy. Precedence for `chatModelRef`:
 *
 *   1. Per-tedi override — `runtimeOverrides.agents.defaults.model.primary`,
 *      normalized to a canonical catalog ref (Tedix OS model setting).
 *   2. Runtime profile policy —
 *      `runtime_profile_id → runtime_profiles.config.modelPolicy.chatModelRef`.
 *   3. The platform default, Azure terra, when it is in the published catalog.
 *
 * The per-surface refs come from the runtime profile. A whole-tedi model pin
 * takes precedence over each explicit surface choice.
 *
 * Read by the tedi runtime DO to pick this role's model. Read-only +
 * tedi-scoped; the runtime calls it over the service binding (org="system").
 */
export const getModelPolicy = authedTedisOs.getModelPolicy
	.use(AUTHZ.tedisAppsRead)
	.handler(async ({ input, context }) => {
		const tedi = await requireTediAccess(context, input.tediId);

		const [catalog, preferences] = await Promise.all([
			getModelCatalogConfig(context.db, tedi.organizationId),
			getOrganizationChatModelPreferences(context.db, tedi.organizationId),
		]);
		const overrideRef = chatModelRefFromRuntimeOverrides(
			tedi.runtimeOverrides,
			catalog.entries,
		);
		const defaultRef = policyRefOrNull(
			PLATFORM_DEFAULT_MODEL_REF,
			catalog.entries,
		);
		const runtimeProfile = tedi.runtimeProfileId
			? await getRuntimeProfileById(context.db, tedi.runtimeProfileId)
			: null;
		const modelPolicy = tediProfileModelPolicy(tedi, runtimeProfile);
		// A schedule with no model of its own starts where new chats start.
		const ownDefaultRef =
			policyRefOrNull(modelPolicy?.chatModelRef, catalog.entries) === null
				? ownDefaultRuntimeRef(preferences, catalog.entries)
				: null;
		return {
			chatModelRef:
				overrideRef ??
				tediPrimaryModel(tedi, runtimeProfile, catalog.entries)?.ref ??
				null,
			cronModelRef:
				overrideRef ??
				policyRefOrNull(modelPolicy?.cronModelRef, catalog.entries) ??
				ownDefaultRef ??
				defaultRef,
			observerModelRef:
				overrideRef ??
				policyRefOrNull(modelPolicy?.observerModelRef, catalog.entries) ??
				defaultRef,
			...(modelPolicy?.generation === undefined
				? {}
				: {
						generation: ModelGenerationPolicySchema.parse(
							modelPolicy.generation,
						),
					}),
			...(modelPolicy?.synthesisModelRef === undefined
				? {}
				: {
						synthesisModelRef:
							overrideRef ??
							policyRefOrNull(modelPolicy.synthesisModelRef, catalog.entries),
					}),
		};
	});

// =============================================================================
// RUNTIME PROJECTION
// =============================================================================

export const getRuntimeProjection = authedTedisOs.getRuntimeProjection
	.use(AUTHZ.tedisAppsRead)
	.handler(async ({ input, context }) => {
		await requireTediAccess(context, input.tediId);

		const snapshot = await getLatestRuntimeSnapshot(context.db, input.tediId);
		const usageEvents = await listUsageEvents(context.db, input.tediId, 50);

		return {
			snapshot: snapshot ?? null,
			usageEvents,
		};
	});

export const ingestRuntimeProjection = tedisOs.ingestRuntimeProjection
	.use(withServiceAuth)
	.handler(async ({ input, context }) => {
		const nowIso = new Date().toISOString();
		const observedAt = input.observedAt ?? nowIso;
		const runtimeStatus = input.runtimeStatus;

		const channelStatus = input.channelStatus
			? Object.fromEntries(
					input.channelStatus.map((c: { channel: string }) => [c.channel, c]),
				)
			: null;
		const deviceStatus = input.devices
			? {
					pending: input.devices.filter(
						(d: { status: string }) => d.status === "pending",
					),
					paired: input.devices.filter(
						(d: { status: string }) => d.status === "paired",
					),
					revoked: input.devices.filter(
						(d: { status: string }) => d.status === "revoked",
					),
				}
			: null;

		const snapshot = await createRuntimeSnapshot(context.db, {
			id: crypto.randomUUID(),
			tediId: input.tediId,
			source: input.source,
			runtimeStatus: runtimeStatus ?? null,
			runtimeVersion: input.runtimeVersion ?? null,
			channelStatus: channelStatus ?? null,
			deviceStatus: deviceStatus ?? null,
			observedAt,
		});

		const usageRows =
			input.usageEvents?.map(
				(event: {
					eventType: string;
					startedAt: string;
					endedAt?: string | null;
					durationMs?: number | null;
					units?: number | null;
					metadata?: Record<string, unknown> | null;
				}) => ({
					id: crypto.randomUUID(),
					tediId: input.tediId,
					eventType: event.eventType,
					startedAt: event.startedAt,
					endedAt: event.endedAt ?? null,
					durationMs: event.durationMs ?? null,
					units: event.units ?? null,
					metadata: event.metadata ?? null,
				}),
			) ?? [];
		await createUsageEvents(context.db, usageRows);

		// NOTE: this used to also ingest `token_snapshot` usage events into a
		// cumulative per-tedi cost ledger (a runtime-scraper pipeline, since
		// removed). Call costs are now ingested directly
		// from AI Gateway logs (apps/api/src/jobs/gateway-cost-ingestion.ts).
		// Settled billable overage is exported asynchronously through the
		// canonical billing ledger and Stripe meter outbox.

		// Keep the tedis table in sync — this was the missing link between
		// runtime projection snapshots and the canonical tedi record.
		// The cron calls ingestRuntimeProjection but never called heartbeat,
		// so runtimeStatus and lastSeenAt on the tedis table stayed stale.
		if (runtimeStatus) {
			const normalizedRuntimeStatus =
				runtimeStatus === "stopped" ? "sleeping" : runtimeStatus;
			// Derive billing state from runtime status:
			// running → active, stopped/sleeping → warm (cron reached it), else cold
			const billingState: "cold" | "warm" | "active" =
				normalizedRuntimeStatus === "running"
					? "active"
					: normalizedRuntimeStatus === "sleeping"
						? "warm"
						: "cold";

			await updateTediHeartbeat(context.db, input.tediId, {
				runtimeStatus: normalizedRuntimeStatus,
				lastSyncAt: observedAt,
				billingState,
				observedAt,
				preserveFreshStart: true,
			});
		}

		return {
			ok: true,
			snapshotId: snapshot.id,
			usageEventCount: usageRows.length,
		};
	});

// =============================================================================
// RUNTIME METADATA (batched, cross-org, service-binding only)
// =============================================================================

// Batched runtime-kind/identity lookup by globally-unique slug for the MCP
// aggregate edge. Service-binding only (withServiceAuth) and cross-org by
// design — slugs are globally unique, and the edge holds only slugs. Returns
// the raw projection; the caller owns the inactive-tedi drop + fail-safe
// semantics so this endpoint stays a pure read.
export const listRuntimeMetaBySlugs = tedisOs.listRuntimeMetaBySlugs
	.use(withServiceAuth)
	.handler(async ({ input, context }) => {
		const data = await listTediRuntimeMetaBySlugs(context.db, input.slugs);
		return { data };
	});

// Tedis a gateway caller may reach directly when the gateway's explicit list
// does not name them. Service-binding only: the gateway states the organization
// it serves and the signed-in person, if any; the ownership rule is applied in
// the query so another person's personal tedi never leaves the API.
export const listCallableBySlugs = tedisOs.listCallableBySlugs
	.use(withServiceAuth)
	.handler(async ({ input, context }) => {
		const data = await listCallableTedisBySlugs(context.db, input);
		return { data };
	});

// =============================================================================
// SNAPSHOT CLEANUP
// =============================================================================
