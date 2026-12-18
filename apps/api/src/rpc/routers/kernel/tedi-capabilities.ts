import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import {
	computeManagedAssignmentsForTedi,
	resolveTediScopes,
} from "@tedix/auth/app-assignment-policy";
import type { DbClient } from "@tedix/db/client";
import type {
	CacheTrace,
	KernelContextCache,
} from "../../../kernel/context-cache";
import { getAppMetadataJson } from "@tedix/db/queries/app-records";
import { getAppsByOrganization } from "@tedix/db/queries/apps";
import {
	getTediLearnedCapabilities,
	type TediLearnedCapability,
} from "@tedix/db/queries/cognitive/learned-capabilities";
import { listSkillLabelsByTediIds } from "@tedix/db/queries/cognitive/skill-catalog";
import { getPolicyPackDefinitionsByIds } from "@tedix/db/queries/control-plane/definitions";
import { markRowsRead } from "@tedix/db/queries/read-marks";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import { getOrganizationById } from "@tedix/db/queries/organizations";
import { resolveWebSearchAccess } from "@tedix/api-contract/schemas/web-search";
import {
	getWorkstationReadinessByTedi,
	type WorkstationReadiness,
} from "@tedix/db/queries/workstation-readiness";
import type { App } from "@tedix/db/schema/apps";
import type { Tedi } from "@tedix/db/schema/tedis";
import {
	type DispatchPolicyLayer,
	parseDispatchPolicyLayer,
} from "./dispatch-policy";

import {
	deriveAvailability,
	deriveEmbodiedCapability,
	hasWorkstationCapability,
	isKernelVisibleTedi,
} from "./tedi-availability";
import {
	DEFAULT_DELEGATION_CONCURRENCY,
	deriveRequiresApproval,
	parseDelegationConcurrency,
} from "./tedi-delegation-policy";
import {
	type DelegationEntrustmentProjection,
	loadTediEntrustments,
} from "./tedi-entrustments";

/** Bounded planner projection. App assignments are configuration hints, not FGA grants. */
export interface TediCapabilityCard {
	tediId: string;
	/** Stable tedi slug — subdomain/identity key. */
	slug: string;
	/** displayName || name || slug. */
	name: string;
	/** Assigned app slugs (config-driven D1 projection of FGA assignment). */
	apps: string[];
	/** Coarse capability/scope groups, e.g. "deploy:read". Small + deduped. */
	scopeGroups: string[];
	/** Registered skill slugs/names for this tedi. */
	skills: string[];
	/** isolate | container. */
	runtimeKind: string;
	/**
	 * Whether this tedi can carry embodied work — shell, filesystem,
	 * long-running processes, coding sessions. This may come from a runtime body
	 * or from a configured workstation adapter.
	 */
	embodied: boolean;
	/** running | standby | archived | sleeping. */
	availability: string;
	/**
	 * Whether the tedi currently holds a WARM workstation lease — the durable,
	 * config-driven "the workstation is up right now" signal (a current
	 * `workstation_leases` seat via `getWorkstationCapableTediIds`). This is the
	 * precise warm-surface signal the dispatch boot-gate keys on for embodied
	 * isolates: `embodied` can be set from a `repoConfig.repoUrl` ALONE (which
	 * would force a cold on-demand workstation spawn), so `embodied === true` does
	 * NOT imply a warm surface — only this flag does.
	 */
	hasWarmWorkstationLease: boolean;
	/**
	 * Whether this tedi carries a CONFIGURED configured repository (`repoConfig.repoUrl`);
	 * the precise CODING signal, narrower than `embodied` (which can be set from a
	 * warm lease alone, e.g. browser/shell work). Used to gate the coding
	 * validation contract injected into the delegation work order.
	 */
	hasRepository: boolean;
	/**
	 * The configured repository itself. Tedis sharing one repository form the
	 * pool a coding delegation may be spread across by live load.
	 */
	repositoryUrl?: string | null;
	/**
	 * Concurrent delegated runs this tedi accepts, from its policy pack's
	 * `workItemConcurrency` (the same per-tedi budget the runtime applies to
	 * fan-out slots). Absent means the default.
	 */
	delegationConcurrency?: number;
	/**
	 * Live workstation CODING readiness, projected from the warm lease row's
	 * metadata (deps installed + tools/secrets/repo ready). The kernel uses this
	 * to avoid dispatching a coding task into a warm-but-not-ready workstation
	 * (the "vitest not found"/`depsReady:false` mid-task failure): a coding route
	 * to a warm lease with `depsReady:false` is held as "warming" rather than
	 * auto-dispatched. Fail-soft: absent readiness ⇒ false (safe false-negative).
	 */
	depsReady: boolean;
	/** All four readiness dimensions ready (tools && secrets && repo && deps). */
	environmentReady: boolean;
	/** Whether work for this tedi requires human approval (default true). */
	requiresApproval: boolean;
	/** Active, unexpired, independently applied task-scoped authority records. */
	delegationEntrustments: DelegationEntrustmentProjection[];
	/**
	 * Evidence-learned capability description (capability flywheel): distilled
	 * nightly by the MemoryReflectionWorkflow from this tedi's graded delegation
	 * outcomes (the `tsel:` rows in `harness_subject_eval_results`) and stored
	 * as a `knowledge_entries` row (`tcap:{tediId}`). Rendered into the router
	 * prompt clearly labeled as evidence-derived, e.g.
	 * `evidence: <description> (n=<evidenceCount>)` — the qualitative
	 * counterpart to the quantitative `track-record=NN%` selection prior.
	 * OPTIONAL so external card constructors are untouched; `null`/absent until
	 * the tedi has enough graded outcomes. Fail-soft: a failed read → null.
	 */
	learnedCapability?: {
		description: string;
		evidenceCount: number;
		updatedAt: string;
	} | null;
	/**
	 * Per-tedi dispatch gating layer, parsed from the tedi policy pack's
	 * `gatingPolicy` slot (the "tedi" layer of the session→tedi→org precedence).
	 * `null` when the pack carries no recognized gating signal — the layered
	 * resolver then defers (behavior unchanged).
	 */
	dispatchPolicy: DispatchPolicyLayer | null;
	mcpCapabilityProfile: string | null;
	/**
	 * Whether this tedi's runtime offers the gateway `web_search` tool: the
	 * organization enabled it and the tedi's tool policy does not exclude it.
	 * The runtime still hides it on a deployment without the AI binding.
	 */
	webSearch?: boolean;
}

const APPS_CAP = 12;
const SCOPE_GROUPS_CAP = 12;
const SKILLS_CAP = 12;

/**
 * Coarsen a capability scope into a stable group token. The tedi profile scope
 * set is already coarse (`mcp:tedis`, `mcp:apps`, …) and passes through. A
 * `tedi:<category>.<action>` form (used elsewhere in the scope vocabulary) is
 * folded to `<category>:<action>`. App capability flags (`deploy`, `checkout`,
 * …) pass through as-is.
 */
function coarsenScope(scope: string): string {
	const mcpGranular = scope.match(
		/^(mcp:[a-z0-9-]+)\.(?:read|write|admin)$/,
	)?.[1];
	if (mcpGranular) return mcpGranular;
	const stripped = scope.startsWith("tedi:")
		? scope.slice("tedi:".length)
		: scope;
	return stripped.replace(".", ":");
}

/**
 * Derive coarse scope groups from the tedi's capability profile scope set plus
 * the capability flags of its assigned apps. Deduped + capped.
 */
function deriveScopeGroups(
	mcpCapabilityProfile: string | null,
	assignedApps: App[],
): string[] {
	const groups = new Set<string>();

	for (const scope of resolveTediScopes(mcpCapabilityProfile)) {
		groups.add(coarsenScope(scope));
	}

	for (const app of assignedApps) {
		const caps = app.metadata?.capabilities;
		if (!caps || typeof caps !== "object") continue;
		if (typeof caps.vertical === "string" && caps.vertical.length > 0) {
			groups.add(caps.vertical);
		}
		for (const [key, value] of Object.entries(caps)) {
			if (key === "vertical") continue;
			if (value === true) {
				groups.add(key);
				continue;
			}
			if (
				value &&
				typeof value === "object" &&
				(value as { enabled?: unknown }).enabled === true
			) {
				groups.add(key);
			}
		}
	}

	return [...groups].slice(0, SCOPE_GROUPS_CAP);
}

/**
 * Build capability cards from batched, organization-scoped reads.
 * Reuse roster and app rows when the caller has already loaded them.
 */
export async function getTediCapabilityCards(
	db: DbClient,
	organizationId: string,
	opts?: {
		tedis?: Tedi[];
		apps?: App[];
		/**
		 * Per-org cache for the slow-changing card pieces (skill labels, policy
		 * packs, learned capabilities). Workstation readiness and entrustments
		 * are liveness/expiry reads and always go to D1.
		 */
		cache?: { cache: KernelContextCache; trace?: CacheTrace };
	},
): Promise<TediCapabilityCard[]> {
	const [allTediRows, appRows] = await Promise.all([
		opts?.tedis ?? getTedisByOrganization(db, organizationId),
		opts?.apps ?? getAppsByOrganization(db, organizationId),
	]);
	const tediRows = allTediRows.filter(isKernelVisibleTedi);

	if (tediRows.length === 0) return [];

	const tediIds = tediRows.map((t) => t.id);
	// Keyed by the roster the pieces were read for, so a roster change can
	// never pair cached pieces with tedis they were not read for.
	const rosterKey = [...tediIds].sort().join(",");
	const cached = <T>(name: string, read: () => Promise<T>): Promise<T> =>
		opts?.cache
			? opts.cache.cache.read(
					organizationId,
					`${name}:${rosterKey}`,
					read,
					opts.cache.trace,
				)
			: read();

	// One batched read each for skills + policy packs (both org+key indexed) plus
	// the bounded org-scoped workstation readiness map (TWO indexed reads, no
	// per-tedi fan-out — same cost as the capable-set read, plus the lease
	// status/metadata columns) plus the learned-capability rows (chunked PK read
	// — one query per 80 tedis, no per-tedi fan-out). Each is fail-soft: a
	// workstation-read failure degrades to an EMPTY map (no isolate falsely
	// marked embodied, no tedi falsely marked deps-ready) and a learned-read
	// failure degrades to cards with no evidence line, preserving
	// safe-by-default.
	const [
		skillRows,
		packRows,
		workstationReadinessByTedi,
		learnedByTedi,
		delegationEntrustmentsByTedi,
		organizationWebSearch,
	] = await Promise.all([
		safeBatch(
			() =>
				cached("skillLabels", () =>
					listSkillLabelsByTediIds(db, organizationId, tediIds),
				),
			[] as { tediId: string | null; slug: string | null; title: string }[],
		),
		safeBatch(
			() => cached("policyPacks", () => loadPolicyPacks(db, tediRows)),
			new Map<string, Record<string, unknown> | null>(),
		),
		safeBatch(
			() => getWorkstationReadinessByTedi(db, organizationId),
			new Map<string, WorkstationReadiness>(),
		),
		safeBatch(
			() =>
				cached("learnedCapabilities", () =>
					getTediLearnedCapabilities(db, organizationId, tediIds),
				),
			new Map<string, TediLearnedCapability>(),
		),
		safeBatch(
			() => loadTediEntrustments(db, organizationId, tediIds),
			new Map<string, DelegationEntrustmentProjection[]>(),
		),
		safeBatch(async (): Promise<unknown> => {
			const organization = await getOrganizationById(db, organizationId);
			return organization?.metadata?.webSearch ?? null;
		}, null),
	]);
	// The warm-lease capability set is exactly the keys of the readiness map (a
	// tedi appears iff it holds a warm/available lease seat), so the existing
	// embodied/hasWarmWorkstationLease logic is unchanged while we additionally
	// carry the per-tedi readiness flags.
	const workstationCapableTediIds = new Set(workstationReadinessByTedi.keys());

	// Group skill slugs/names by tedi (deduped, capped).
	const skillsByTedi = new Map<string, string[]>();
	for (const row of skillRows) {
		if (!row.tediId) continue;
		const label = row.slug ?? row.title;
		if (!label) continue;
		const list = skillsByTedi.get(row.tediId) ?? [];
		if (list.length < SKILLS_CAP && !list.includes(label)) list.push(label);
		skillsByTedi.set(row.tediId, list);
	}

	const appsById = new Map(appRows.map((app) => [app.id, app]));

	return tediRows.map((tedi) =>
		buildCard(
			tedi,
			appRows,
			appsById,
			skillsByTedi,
			packRows,
			workstationCapableTediIds,
			workstationReadinessByTedi,
			learnedByTedi,
			delegationEntrustmentsByTedi,
			organizationWebSearch,
		),
	);
}

/**
 * Build one card. Per-tedi enrichment is wrapped so a single failure degrades
 * to the thin card (empty arrays, requiresApproval true) instead of throwing.
 */
function buildCard(
	tedi: Tedi,
	allApps: App[],
	appsById: Map<string, App>,
	skillsByTedi: Map<string, string[]>,
	packByTedi: Map<string, Record<string, unknown> | null>,
	workstationCapableTediIds: Set<string>,
	workstationReadinessByTedi: Map<string, WorkstationReadiness>,
	learnedByTedi: Map<string, TediLearnedCapability>,
	delegationEntrustmentsByTedi: Map<string, DelegationEntrustmentProjection[]>,
	organizationWebSearch: unknown,
): TediCapabilityCard {
	const readiness = workstationReadinessByTedi.get(tedi.id);
	const learned = learnedByTedi.get(tedi.id);
	const base: TediCapabilityCard = {
		tediId: tedi.id,
		slug: tedi.slug,
		name: tedi.displayName || tedi.name || tedi.slug,
		apps: [],
		scopeGroups: [],
		skills: [],
		runtimeKind: tedi.runtimeKind ?? "agent",
		embodied: deriveEmbodiedCapability({
			repoConfig: tedi.repoConfig,
			hasWorkstationLease: workstationCapableTediIds.has(tedi.id),
		}),
		availability: deriveAvailability(tedi),
		// The actual warm-lease signal (independent of `embodied`/`availability`):
		// sourced from the org-scoped warm-lease set, so it never throws here.
		hasWarmWorkstationLease: workstationCapableTediIds.has(tedi.id),
		// CODING signal: a configured configured repository only (NOT a warm lease), so a
		// warm-lease-only / browser tedi is not marked as coding. Fail-soft: absent
		// repoConfig means false.
		hasRepository: hasWorkstationCapability({
			repoConfig: tedi.repoConfig,
		}),
		repositoryUrl: tedi.repoConfig?.repoUrl?.trim() || null,
		delegationConcurrency: DEFAULT_DELEGATION_CONCURRENCY,
		// Live coding readiness off the warm lease metadata (fail-soft: absent ⇒
		// false → kernel holds "warming" rather than dispatching into an unproven env).
		depsReady: readiness?.depsReady ?? false,
		environmentReady: readiness?.environmentReady ?? false,
		requiresApproval: true,
		delegationEntrustments: delegationEntrustmentsByTedi.get(tedi.id) ?? [],
		// Evidence-derived description (fail-soft: absent row / failed read → null).
		// Set on the BASE card — like the workstation signals — so a later
		// enrichment failure can't drop the evidence line.
		learnedCapability: learned
			? {
					description: learned.learnedDescription,
					evidenceCount: learned.evidenceCount,
					updatedAt: learned.updatedAt,
				}
			: null,
		dispatchPolicy: null,
		mcpCapabilityProfile: tedi.mcpCapabilityProfile ?? null,
		webSearch: resolveWebSearchAccess({
			organization: organizationWebSearch,
			tediPolicy: tedi.toolPolicy?.webSearch,
			runtimeTools: tedi.toolPolicy?.runtimeTools,
		}).enabled,
	};

	try {
		const decisions = computeManagedAssignmentsForTedi(
			allApps.map((app) => ({
				id: app.id,
				name: app.name,
				slug: app.slug ?? app.id,
				metadata: getAppMetadataJson(app),
			})),
			{
				id: tedi.id,
				slug: tedi.slug,
				mcpCapabilityProfile: tedi.mcpCapabilityProfile,
				tags: tedi.tags,
			},
		);

		const assignedApps = decisions
			.map((d) => appsById.get(d.appId))
			.filter((app): app is App => app !== undefined);

		base.apps = decisions.map((d) => d.appSlug).slice(0, APPS_CAP);
		base.scopeGroups = deriveScopeGroups(
			tedi.mcpCapabilityProfile,
			assignedApps,
		);
		base.skills = skillsByTedi.get(tedi.id) ?? [];
		const packDefinition = packByTedi.get(tedi.id);
		base.requiresApproval = deriveRequiresApproval(
			packDefinition,
			// Per-tedi override wins over the pack when set. Fail-soft: the field
			// is typed as TediGovernanceOverride | null | undefined so any malformed
			// JSON parses to an unknown shape; `deriveRequiresApproval` guards on
			// `typeof .requiresApproval === "boolean"` and falls through to pack.
			tedi.governanceOverride,
		);
		// Tedi gating layer: parse the pack's `gatingPolicy` slot (distinct from the
		// `governancePolicy` slot that feeds `requiresApproval`). Fail-soft → null.
		base.dispatchPolicy = parseDispatchPolicyLayer(
			packDefinition?.gatingPolicy,
		);
		base.delegationConcurrency = parseDelegationConcurrency(packDefinition);
	} catch (error) {
		console.warn(
			`[tediCapabilities] enrichment failed for tedi ${tedi.id}; degrading to thin card`,
			{ exception: safeExceptionTopology(error) },
		);
	}

	return base;
}

/**
 * Load the governance definition of each tedi's policy pack in ONE batched read
 * (deduped pack ids), keyed back by tediId. Tedis with no `policyPackId` map to
 * `null` (→ requiresApproval defaults true).
 */
async function loadPolicyPacks(
	db: DbClient,
	tediRows: Tedi[],
): Promise<Map<string, Record<string, unknown> | null>> {
	const result = new Map<string, Record<string, unknown> | null>();
	const packIds = [
		...new Set(
			tediRows
				.map((t) => t.policyPackId)
				.filter((id): id is string => Boolean(id)),
		),
	];

	if (packIds.length === 0) {
		for (const tedi of tediRows) result.set(tedi.id, null);
		return result;
	}

	const defById = await getPolicyPackDefinitionsByIds(db, packIds);

	for (const tedi of tediRows) {
		result.set(
			tedi.id,
			tedi.policyPackId ? (defById.get(tedi.policyPackId) ?? null) : null,
		);
	}
	// Read tracking: each pack row actually loaded counts as read by its org.
	const readByOrg = new Map<string, Set<string>>();
	for (const tedi of tediRows) {
		if (!tedi.policyPackId || !defById.has(tedi.policyPackId)) continue;
		const ids = readByOrg.get(tedi.organizationId) ?? new Set<string>();
		ids.add(tedi.policyPackId);
		readByOrg.set(tedi.organizationId, ids);
	}
	await Promise.all(
		[...readByOrg].map(([orgId, ids]) =>
			markRowsRead(db, orgId, "policy_pack", [...ids]),
		),
	);
	return result;
}

/**
 * Run a single batched read defensively: any failure degrades to the fallback
 * rather than throwing, keeping the whole card assembly fail-soft.
 */
async function safeBatch<T>(read: () => Promise<T>, fallback: T): Promise<T> {
	try {
		return await read();
	} catch (error) {
		console.warn("[tediCapabilities] batch read failed; degrading", {
			exception: safeExceptionTopology(error),
		});
		return fallback;
	}
}
