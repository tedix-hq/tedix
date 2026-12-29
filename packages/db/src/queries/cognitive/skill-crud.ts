import { and, eq, exists, isNull } from "drizzle-orm";
import { skillSlug } from "@tedix/api-contract/utils/skill-slug";
import type { DbClient } from "../../client";
import { skillEntries, skillSchedules } from "../../schema-pg/tables/skills";
import type { NewSkillEntry, SkillEntry } from "../../schema/cognitive";
import { getAffectedRows } from "../../utils/d1-result";
import { isUniqueConstraintError } from "../../utils/unique-constraint";
import {
	assertSkillPaceLayerEval,
	isSkillLifecyclePromotion,
	isSkillReturnFromArchive,
	skillEvalGateCondition,
} from "../skill-eval-gates";
import {
	assertForcedSkillPromotionAuthority,
	assertInitialSkillLifecycleState,
	type ForcedSkillPromotionAuthority,
	SkillLifecycleTransitionError,
} from "../skill-lifecycle-rules";
import { assertSkillLifecycleTransition } from "../skill-lifecycle";
import {
	paceLayerForLifecycle,
	SkillPaceLayerOverrideError,
} from "../skill-pace-layer";
import { disableSkillScheduleInContent } from "../skill-schedules/lifecycle";
import { keepSkillConnectionAccess } from "../connection-access/skill-revision-access";
import { getSkillEntry } from "./skill-lookups";
import { resolveSkillMcpAppBindings } from "./skill-mcp-content-bindings";

export async function createSkillEntry(
	db: DbClient,
	entry: Omit<NewSkillEntry, "paceLayer"> &
		Partial<Pick<NewSkillEntry, "paceLayer">>,
): Promise<SkillEntry> {
	assertInitialSkillLifecycleState(entry.lifecycleState);
	const lifecycleState = entry.lifecycleState ?? "draft";
	// WS6 pace-layer auto-classification: new rows are drafts → innovation.
	const paceLayer = entry.paceLayer ?? paceLayerForLifecycle(lifecycleState);
	// NOTE: D1's HTTP API rejects interactive transactions ("Failed query: begin").
	// We do a read-then-insert without wrapping in a transaction. The slug
	// collision check is a best-effort race guard; the unique index on
	// (organization_id, slug) is the real safety net.
	const id = entry.id ?? crypto.randomUUID();
	const mcpAppBindings =
		entry.mcpAppBindings !== undefined
			? entry.mcpAppBindings
			: await resolveSkillMcpAppBindings(db, {
					organizationId: entry.organizationId,
					content: entry.content,
				});
	let slug = entry.slug;
	if (!slug && entry.title) {
		const base = skillSlug(entry.title);
		slug = base;
		const existing = await db.query.skillEntries.findFirst({
			where: { organizationId: entry.organizationId, slug },
		});
		if (existing) {
			slug = `${base}-${id.slice(0, 8)}`;
		}
	}
	try {
		const [created] = await db
			.insert(skillEntries)
			.values({
				...entry,
				id,
				slug,
				lifecycleState,
				paceLayer,
				mcpAppBindings,
			})
			.returning();
		if (!created) throw new Error(`Failed to create skill entry: ${id}`);
		return created;
	} catch (err) {
		// If the unique index trips (concurrent insert with the same auto-slug),
		// fall back to a UUID-suffixed slug and retry once.
		if (!entry.slug && entry.title && isUniqueConstraintError(err)) {
			const fallbackSlug = `${skillSlug(entry.title)}-${id.slice(0, 8)}`;
			const [created] = await db
				.insert(skillEntries)
				.values({
					...entry,
					id,
					slug: fallbackSlug,
					lifecycleState,
					paceLayer,
					mcpAppBindings,
				})
				.returning();
			if (!created)
				throw new Error(`Failed to create skill entry on retry: ${id}`);
			return created;
		}
		throw err;
	}
}

export interface UpdateSkillEntryOptions {
	/**
	 * Override for execute-to-promote lifecycle gating. The handler layer must
	 * verify the caller via the capability-mutation-gate allowlist and pass the
	 * proven identity as `forceAuthority` — a force PROMOTION without a named
	 * authority is rejected at this layer (fails closed).
	 */
	force?: boolean;
	/**
	 * Disposer separation: who is exercising the force promotion. Required
	 * for upward transitions when `force` is set; a `tedi` authority is
	 * rejected when it equals the entry's authoring identity.
	 */
	forceAuthority?: ForcedSkillPromotionAuthority;
	/** Internal: lifecycle write performed by muscle-memory crystallization. */
	via?: "crystallize";
	/** Baseline promotion can preserve both lifecycle and ownership. */
	promotion?: true;
	/**
	 * Defense in depth: when set, both the lifecycle pre-read and the UPDATE
	 * itself are additionally scoped to this organization, so a foreign-org id
	 * can never mutate a row even if a handler's own scoping regresses.
	 */
	organizationId?: string;
	expectedRevision?: number;
}

export async function updateSkillEntry(
	db: DbClient,
	id: string,
	updates: Partial<NewSkillEntry>,
	options?: UpdateSkillEntryOptions,
): Promise<void> {
	// WS6: a manual pace-layer override is governance metadata — it rides the
	// same force-authority path as lifecycle overrides (human/operator only).
	if (updates.paceLayer !== undefined && !options?.force) {
		throw new SkillPaceLayerOverrideError(
			"paceLayer is auto-derived from lifecycle; a manual override requires the human/operator force path",
			{ skillId: id, to: updates.paceLayer ?? "innovation" },
		);
	}
	const scopedWhere = options?.organizationId
		? and(
				eq(skillEntries.id, id),
				eq(skillEntries.organizationId, options.organizationId),
			)!
		: eq(skillEntries.id, id);
	// Executable skills require ledger evidence; instruction-only activation
	// and demotions/archival need no workflow run.
	// Force promotions carry the proposer≠approver backstop instead.
	if (updates.lifecycleState != null) {
		const rows = await db
			.select({
				id: skillEntries.id,
				organizationId: skillEntries.organizationId,
				lifecycleState: skillEntries.lifecycleState,
				tediId: skillEntries.tediId,
				proposedByTediId: skillEntries.proposedByTediId,
				files: skillEntries.files,
			})
			.from(skillEntries)
			.where(scopedWhere)
			.limit(1);
		const current = rows[0];
		if (current && updates.lifecycleState !== current.lifecycleState) {
			if (options?.force) {
				assertForcedSkillPromotionAuthority(
					current,
					updates.lifecycleState,
					options.forceAuthority,
				);
			} else {
				await assertSkillLifecycleTransition(
					db,
					{
						...current,
						// Adding or removing a workflow in this write cannot skip its gate.
						files: { ...current.files, ...updates.files },
					},
					updates.lifecycleState,
					{ via: options?.via },
				);
			}
		}
	}
	let fenceWhere = scopedWhere;
	let fencedFrom: NonNullable<SkillEntry["lifecycleState"]> | undefined;
	let evalGate: ReturnType<typeof skillEvalGateCondition> | undefined;
	if (
		updates.lifecycleState != null ||
		updates.paceLayer != null ||
		updates.tediId === null ||
		options?.promotion === true
	) {
		const [current] = await db
			.select({
				id: skillEntries.id,
				organizationId: skillEntries.organizationId,
				lifecycleState: skillEntries.lifecycleState,
				tediId: skillEntries.tediId,
				paceLayer: skillEntries.paceLayer,
				revision: skillEntries.revision,
				updatedAt: skillEntries.updatedAt,
				content: skillEntries.content,
				files: skillEntries.files,
				inputSchema: skillEntries.inputSchema,
				agentSkillsFormat: skillEntries.agentSkillsFormat,
				archivedFrom: skillEntries.archivedFrom,
			})
			.from(skillEntries)
			.where(scopedWhere)
			.limit(1);
		if (current) {
			const layer =
				updates.paceLayer ??
				(updates.lifecycleState != null
					? paceLayerForLifecycle(updates.lifecycleState)
					: current.paceLayer);
			const detachingOwner = updates.tediId === null && current.tediId !== null;
			const promotion =
				options?.promotion === true ||
				(updates.lifecycleState != null &&
					isSkillLifecyclePromotion(
						current.lifecycleState,
						updates.lifecycleState,
					)) ||
				layer !== current.paceLayer ||
				detachingOwner;
			if (promotion) {
				// Certification belongs to the evaluated content. Edit first, then evaluate and promote.
				const substantiveEdit = (
					["content", "files", "inputSchema", "agentSkillsFormat"] as const
				).some(
					(key) =>
						updates[key] !== undefined &&
						JSON.stringify(updates[key]) !== JSON.stringify(current[key]),
				);
				const returning =
					!substantiveEdit &&
					updates.lifecycleState != null &&
					isSkillReturnFromArchive(
						current,
						updates.lifecycleState,
						options?.force === true &&
							options.forceAuthority?.kind === "operator",
					);
				// A saved instruction-only draft has no workflow to certify.
				const turningOnInstructions =
					(current.lifecycleState ?? "draft") === "draft" &&
					updates.lifecycleState === "active" &&
					updates.paceLayer === undefined &&
					!options?.promotion &&
					!detachingOwner &&
					!substantiveEdit &&
					current.files?.["scripts/workflow.ts"] === undefined;
				if (!returning && !turningOnInstructions) {
					await assertSkillPaceLayerEval(
						db,
						current,
						layer,
						!substantiveEdit,
						updates.lifecycleState ?? undefined,
					);
					evalGate = skillEvalGateCondition(db, layer, !substantiveEdit);
				}
				fencedFrom = current.lifecycleState ?? "draft";
				fenceWhere = and(
					scopedWhere,
					eq(skillEntries.revision, current.revision),
					eq(skillEntries.paceLayer, current.paceLayer),
					current.lifecycleState === null
						? isNull(skillEntries.lifecycleState)
						: eq(skillEntries.lifecycleState, current.lifecycleState),
					current.updatedAt === null
						? isNull(skillEntries.updatedAt)
						: eq(skillEntries.updatedAt, current.updatedAt),
					turningOnInstructions
						? current.files === null
							? isNull(skillEntries.files)
							: eq(skillEntries.files, current.files)
						: undefined,
				)!;
			}
		}
	}
	// WS6 pace-layer auto-classification: every lifecycle transition re-derives
	// the layer unless the caller explicitly overrides it in the same write.
	let patch =
		updates.lifecycleState != null && updates.paceLayer === undefined
			? { ...updates, paceLayer: paceLayerForLifecycle(updates.lifecycleState) }
			: updates;
	// A content write re-derives the MCP namespace → app id bindings, keeping
	// existing ones whose app still exists so a renamed app stays bound.
	if (updates.content !== undefined && updates.mcpAppBindings === undefined) {
		const [current] = await db
			.select({
				organizationId: skillEntries.organizationId,
				mcpAppBindings: skillEntries.mcpAppBindings,
			})
			.from(skillEntries)
			.where(scopedWhere)
			.limit(1);
		if (current) {
			patch = {
				...patch,
				mcpAppBindings: await resolveSkillMcpAppBindings(db, {
					organizationId: current.organizationId,
					content: updates.content,
					existing: current.mcpAppBindings,
				}),
			};
		}
	}
	const now = new Date().toISOString();
	if (updates.lifecycleState != null && updates.lifecycleState !== "archived")
		patch = { ...patch, archivedFrom: null };
	if (updates.lifecycleState === "archived") {
		const current = await getSkillEntry(db, id, options?.organizationId);
		if (!current) return;
		const revision = updates.revision ?? current.revision + 1;
		patch = {
			...patch,
			content: disableSkillScheduleInContent(
				updates.content ?? current.content,
			),
			revision,
			// Archiving an archived skill again keeps the first record.
			...(current.lifecycleState === "archived"
				? {}
				: {
						archivedFrom: {
							lifecycleState: current.lifecycleState ?? "draft",
							revision,
							content: current.content,
							paceLayer: current.paceLayer,
						},
					}),
		};
		fencedFrom ??= current.lifecycleState ?? "draft";
		fenceWhere = and(fenceWhere, eq(skillEntries.revision, current.revision))!;
	}
	if (options?.expectedRevision !== undefined) {
		fenceWhere = and(
			fenceWhere,
			eq(skillEntries.revision, options.expectedRevision),
		)!;
	}
	const write = db
		.update(skillEntries)
		.set({ ...patch, updatedAt: now })
		.where(evalGate ? and(fenceWhere, evalGate) : fenceWhere)
		.returning({ id: skillEntries.id });
	const before =
		patch.revision === undefined
			? undefined
			: await getSkillEntry(db, id, options?.organizationId);
	const keepAccess = before ? keepSkillConnectionAccess(db, before, patch) : [];
	let applied;
	if (updates.lifecycleState === "archived") {
		const archivedSkill = db
			.select({ id: skillEntries.id })
			.from(skillEntries)
			.where(
				and(
					scopedWhere,
					eq(skillEntries.lifecycleState, "archived"),
					eq(skillEntries.organizationId, skillSchedules.organizationId),
				),
			);
		[applied] = await db.batch([
			write,
			db
				.update(skillSchedules)
				.set({ enabled: false, updatedAt: now })
				.where(and(eq(skillSchedules.skillId, id), exists(archivedSkill))),
			...keepAccess,
		]);
	} else {
		[applied] = await db.batch([write, ...keepAccess]);
	}
	if (
		(fencedFrom !== undefined || options?.expectedRevision !== undefined) &&
		applied.length === 0
	) {
		// With an eval gate, a matching snapshot isolates the gate as the blocker.
		const evalBlocked =
			evalGate !== undefined &&
			(
				await db
					.select({ id: skillEntries.id })
					.from(skillEntries)
					.where(fenceWhere)
					.limit(1)
			).length > 0;
		throw new SkillLifecycleTransitionError(
			evalBlocked
				? "The skill's eval policy no longer admits promotion; re-read and evaluate the current revision"
				: "A concurrent change prevented the skill update; re-read the skill and retry",
			{
				skillId: id,
				from: fencedFrom ?? "draft",
				to: updates.lifecycleState ?? fencedFrom ?? "draft",
				rule: evalBlocked ? "pace_layer_requires_eval" : "concurrent_change",
			},
		);
	}
}

export async function deleteSkillEntry(
	db: DbClient,
	id: string,
	orgId: string,
): Promise<boolean> {
	const result = await db
		.delete(skillEntries)
		.where(
			and(eq(skillEntries.id, id), eq(skillEntries.organizationId, orgId)),
		);
	return getAffectedRows(result) !== 0;
}
