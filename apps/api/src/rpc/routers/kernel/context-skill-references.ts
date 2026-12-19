import type { DbClient } from "@tedix/db/client";
import {
	getSkillEntryBySlug,
	isSkillReadableByTedi,
} from "@tedix/db/queries/cognitive/skill-lookups";
import { selectSkillsForTurn } from "@tedix/context-core/skill-retrieval";
import {
	SKILL_RETRIEVAL_LIFECYCLE_PRIORITY,
	SKILL_RETRIEVAL_MAX_TOP_K,
} from "@tedix/context-core/skill-retrieval-options";
import { parseSkillReferences } from "@tedix/api-contract/utils/skill-reference";
import { safeRead } from "./context-app-capabilities";
import type { KernelContext } from "./context-types";

/**
 * Can this row back an operator `/skill <slug>` reference on a Home turn?
 *
 * One predicate, used by both the enqueue-time validation and the planning-time
 * injection, so "the composer accepted it" and "the turn loaded it" can never
 * disagree. Two gates, both load-bearing:
 *
 *  - Scope: `isSkillReadableByTedi(row)` with no tedi — the un-widened half of
 *    `readableSkillCondition`. Home has no single fixed tedi, so only org-level
 *    non-private rows are readable. This is also what stops a reference from
 *    being used to probe another tedi's private library.
 *  - Lifecycle: the same `SKILL_RETRIEVAL_LIFECYCLE_PRIORITY` table the act-time
 *    retriever gates on. A draft, stale, or archived skill never passed the
 *    execute-to-promote gate and carries no evidence to steer a turn, so naming
 *    it explicitly does not make it injectable.
 */
export function isInjectableSkillReference(
	row:
		| {
				tediId?: string | null;
				visibility: string;
				lifecycleState?: string | null;
		  }
		| undefined,
): boolean {
	if (!row) return false;
	if (
		!isSkillReadableByTedi(row as Parameters<typeof isSkillReadableByTedi>[0])
	)
		return false;
	return (
		SKILL_RETRIEVAL_LIFECYCLE_PRIORITY[row.lifecycleState ?? ""] !== undefined
	);
}

/**
 * Referenced slugs in `content` that do not resolve to an injectable skill.
 *
 * Used by the enqueue path to refuse a turn whose reference would silently do
 * nothing. Returns `[]` for a message with no references, and performs no reads
 * in that case — the overwhelmingly common path.
 */
export async function unresolvedSkillReferences(
	db: DbClient,
	organizationId: string,
	content: string,
): Promise<string[]> {
	const slugs = parseSkillReferences(content).slice(
		0,
		SKILL_RETRIEVAL_MAX_TOP_K,
	);
	if (slugs.length === 0) return [];
	const rows = await Promise.all(
		slugs.map((slug) =>
			safeRead(
				() => getSkillEntryBySlug(db, organizationId, slug),
				undefined,
				"referencedSkill",
			),
		),
	);
	return slugs.filter((_, index) => !isInjectableSkillReference(rows[index]));
}

export function readReferencedSkills(
	db: DbClient,
	organizationId: string,
	operatorMessage: string | undefined,
) {
	// Operator skill references (`/skill <slug>`). Bounded by the shared top-K
	// ceiling so a pasted wall of references cannot turn one turn into an
	// unbounded fan-out of reads; the remainder is reported unresolved rather
	// than silently ignored. Each read is a single indexed slug lookup and joins
	// the same first wave as every other assembly read.
	const referencedSlugs = parseSkillReferences(operatorMessage ?? "");
	const injectableSlugs = referencedSlugs.slice(0, SKILL_RETRIEVAL_MAX_TOP_K);
	const referencedSkillRowsPromise =
		injectableSlugs.length > 0
			? Promise.all(
					injectableSlugs.map((slug) =>
						safeRead(
							() => getSkillEntryBySlug(db, organizationId, slug),
							undefined,
							"referencedSkill",
						),
					),
				)
			: Promise.resolve([]);
	return { referencedSlugs, injectableSlugs, referencedSkillRowsPromise };
}

/**
 * Resolve the operator's references through the shared retrieval seam — the
 * same retrieve leg the Agent runtime uses, given a stronger signal, not a
 * second injection path. A row that fails
 * {@link isInjectableSkillReference} is treated as absent and reported
 * unresolved.
 */
export function resolveReferencedSkills(
	{ referencedSlugs, injectableSlugs }: ReturnType<typeof readReferencedSkills>,
	referencedSkillRows: Awaited<ReturnType<typeof getSkillEntryBySlug>>[],
	operatorMessage: string | undefined,
): KernelContext["referencedSkills"] {
	if (referencedSlugs.length === 0) return undefined;
	const corpus = referencedSkillRows
		.filter((row): row is NonNullable<typeof row> =>
			isInjectableSkillReference(row),
		)
		.map((row) => ({
			id: row.id,
			slug: row.slug,
			title: row.title,
			summary: row.summary,
			description: row.description,
			tags: row.tags,
			toolIds: row.toolIds,
			lifecycleState: row.lifecycleState,
			successCount: row.successCount,
			failureCount: row.failureCount,
			lastUsedAt: row.lastUsedAt,
			content: row.content,
			preconditions: row.preconditions,
		}));
	const selection = selectSkillsForTurn(corpus, operatorMessage ?? "", {
		referencedSlugs: injectableSlugs,
		topK: SKILL_RETRIEVAL_MAX_TOP_K,
	});
	return {
		matches: selection.matches,
		// References past the ceiling never got a read; they are
		// unresolved for this turn and the operator is told so.
		unresolved: [
			...selection.unresolvedReferences,
			...referencedSlugs.slice(SKILL_RETRIEVAL_MAX_TOP_K),
		],
	};
}
