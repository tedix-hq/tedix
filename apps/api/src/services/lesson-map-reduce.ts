/**
 * Map-reduce distillation of a person's whole decision history into lessons.
 *
 * The per-scope distiller (`lesson-distiller.ts`) reads only a few hundred
 * replies, so a rule a person restated across hundreds of sessions could be
 * missed. This reads ALL of one person's decision replies (live decision
 * capture and imported historic sessions), as Workflow steps:
 *
 *   MAP     the replies in chunks of CHUNK_REPLIES, newest first; the
 *           distiller model lists candidate rules per chunk, each with a
 *           subject and the replies that state it (cited, so it is checked).
 *   REDUCE  candidates from every chunk merged by meaning in two model passes
 *           (word overlap when the model is unavailable), the second ordering
 *           rules by importance; a merged rule counts the distinct sessions
 *           behind it and, on conflict, the newer one wins. A rule survives
 *           when two or more sessions state it, or one states it as standing
 *           ("always", "never", ...); a thinly supported rule nobody restated
 *           for FADE_DAYS fades.
 *   WRITE   a standing "how the user works" lesson (cross-subject rules,
 *           delivered first in every session), one standing lesson per
 *           repository (its most supported rules, delivered first there), and
 *           one lesson per subject and scope for the rest: a rule from one
 *           repository stays in that repository; anything else is outside any.
 *
 * INCREMENTAL  a new decision re-distils only what it touches: the person's
 *           current lessons (their rules, as stored) plus the decisions
 *           since the last run, mapped in one call and merged against the
 *           existing rules that share its topic. Seconds, not minutes; the
 *           nightly run re-reads the whole history.
 *
 * Writes supersede the miner's own earlier lessons for that person; a lesson
 * a person reviewed or archived is never touched, and neither its decisions
 * nor its rules are learned again. Nothing is written when the person's
 * history has not changed since the last complete run (idempotent), or when
 * no rule survived (a failed run never wipes lessons).
 */

import type { DbClient } from "@tedix/db/client";
import { holdLessonForRedistillation } from "@tedix/db/queries/memory-graph/agent-lesson-evidence";
import type { WorkflowStepConfig } from "cloudflare:workers";
import { isReplaceableLesson } from "./learning-feed-lessons";
import { LEARNING_MODEL_SURFACES, type DistillEnv } from "./lesson-distiller";
import {
	type ChunkReply,
	mapChunk,
	mapChunkFailureAttribution,
	type PageCursor,
	readOwnerChunk,
	rec,
	type RuleCandidate,
	text,
} from "./lesson-map";
import {
	MAP_REDUCE_VERSION,
	ownerLessons,
	planLessons,
	prepareOwners,
} from "./lesson-plan";
import { reduceCandidates } from "./lesson-reduce";
import { sharedWords } from "./lesson-rules";
import {
	mergeIncrementally,
	storedRules,
	writeOwnerLessons,
} from "./lesson-write";
import { organizationModelEnv } from "./unrouted-model-egress";

/** At most this many chunks per person per run (4,500 replies). */
export const MAX_CHUNKS = 30;

/** A durable Workflow step (`step.do`), or a direct call in tests. */
export type StepRunner = <T>(
	name: string,
	config: WorkflowStepConfig,
	body: () => Promise<T>,
) => Promise<T>;

export interface DistillationResult {
	owners: number;
	ownersSkipped: number;
	chunks: number;
	chunksFailed: number;
	repliesRead: number;
	rules: number;
	lessonsWritten: number;
	lessonsKept: number;
	lessonsSuperseded: number;
}

/**
 * Distil the selected owners' whole decision history, one Workflow step per chunk
 * so the run stays inside Workers limits and resumes where it stopped.
 */
export async function distillPersonalLessons(
	step: StepRunner,
	db: DbClient,
	env: DistillEnv,
	orgId: string,
	ownerUserId?: string,
): Promise<DistillationResult> {
	env = organizationModelEnv(env, db, orgId, {
		billWorkersAiSurface: LEARNING_MODEL_SURFACES,
	});
	const result: DistillationResult = {
		owners: 0,
		ownersSkipped: 0,
		chunks: 0,
		chunksFailed: 0,
		repliesRead: 0,
		rules: 0,
		lessonsWritten: 0,
		lessonsKept: 0,
		lessonsSuperseded: 0,
	};
	const owners = await step(
		"lessons-prepare",
		{ retries: { limit: 2, delay: "5 seconds" }, timeout: "1 minute" },
		() => prepareOwners(db, orgId, ownerUserId),
	);
	for (const owner of owners) {
		result.owners++;
		if (owner.skip) {
			result.ownersSkipped++;
			continue;
		}
		const id = owner.ownerUserId;
		const covered = new Set(owner.covered);
		const candidates: RuleCandidate[] = [];
		let cursor: PageCursor | null = null;
		let complete = true;
		for (let chunk = 0; chunk < MAX_CHUNKS; chunk++) {
			const before: PageCursor | null = cursor;
			const page: { replies: ChunkReply[]; next: PageCursor | null } =
				await step(
					`lessons-page:${id}:${chunk}`,
					{ retries: { limit: 2, delay: "5 seconds" }, timeout: "1 minute" },
					() => readOwnerChunk(db, { orgId, ownerUserId: id, before, covered }),
				);
			result.chunks++;
			result.repliesRead += page.replies.length;
			try {
				candidates.push(
					...(await step(
						`lessons-map:${id}:${chunk}`,
						{
							retries: {
								limit: 2,
								delay: "10 seconds",
								backoff: "exponential",
							},
							timeout: "4 minutes",
						},
						() => mapChunk(env, page.replies),
					)),
				);
			} catch (error) {
				console.error(
					`[learning-feed] map chunk ${chunk} failed`,
					mapChunkFailureAttribution(error, {
						chunk,
						replies: page.replies.length,
					}),
				);
				result.chunksFailed++;
				complete = false;
			}
			cursor = page.next;
			if (!cursor) break;
			if (chunk === MAX_CHUNKS - 1) complete = false;
		}
		const lessons = await step(
			`lessons-reduce:${id}`,
			{ retries: { limit: 1, delay: "10 seconds" }, timeout: "5 minutes" },
			async () => {
				const rules = await reduceCandidates(env, candidates, owner.blocked);
				return { count: rules.length, lessons: planLessons(id, rules) };
			},
		);
		result.rules += lessons.count;
		const written = await step(
			`lessons-write:${id}`,
			{ retries: { limit: 2, delay: "5 seconds" }, timeout: "2 minutes" },
			() =>
				writeOwnerLessons(db, {
					orgId,
					ownerUserId: id,
					lessons: lessons.lessons,
					signature: owner.signature,
					complete,
				}),
		);
		result.lessonsWritten += written.written;
		result.lessonsKept += written.kept;
		result.lessonsSuperseded += written.superseded;
	}
	return result;
}

export interface IncrementalResult {
	/** `full`: no current lessons to build on; the whole history is needed. */
	status: "updated" | "unchanged" | "full";
	replies: number;
	lessonsWritten: number;
	lessonsKept: number;
	lessonsSuperseded: number;
}

/**
 * Re-distil one person's lessons from their current lessons and the
 * decisions since the last run. Returns `full` when there is nothing to build
 * on (no current lessons, an older format, or more new decisions than one
 * chunk), and the caller runs `distillPersonalLessons` instead.
 */
export async function distillOwnerIncrementally(
	step: StepRunner,
	db: DbClient,
	env: DistillEnv,
	orgId: string,
	ownerUserId: string,
): Promise<IncrementalResult> {
	env = organizationModelEnv(env, db, orgId, {
		billWorkersAiSurface: LEARNING_MODEL_SURFACES,
	});
	const result: IncrementalResult = {
		status: "unchanged",
		replies: 0,
		lessonsWritten: 0,
		lessonsKept: 0,
		lessonsSuperseded: 0,
	};
	const quick = {
		retries: { limit: 2, delay: "2 seconds" },
		timeout: "1 minute",
	} as const;
	const base = await step("lessons-inc-base", quick, async () => {
		const [owner] = await prepareOwners(db, orgId, ownerUserId);
		if (!owner) return null;
		const rows = (await ownerLessons(db, orgId, ownerUserId)).filter(
			isReplaceableLesson,
		);
		const runs = rows.map((row) =>
			rec(rec(rec(row.metadata).learningFeed).mapReduce),
		);
		if (
			rows.length === 0 ||
			rows.some(
				(row) =>
					rec(rec(rec(row.metadata).learningFeed).evidence).state === "held",
			) ||
			runs.some((r) => r.version !== MAP_REDUCE_VERSION)
		)
			return { owner, rules: null, since: "", settled: -1 };
		const rules: RuleCandidate[] = [];
		for (const row of rows) {
			const stored = storedRules(row);
			if (!stored) return { owner, rules: null, since: "", settled: -1 };
			rules.push(...stored);
		}
		return {
			owner,
			rules,
			since:
				runs
					.map((r) => text(r.newestAt))
					.sort()
					.at(-1) ?? "",
			settled: Math.max(...runs.map((r) => Number(r.settled ?? -1))),
		};
	});
	if (!base) return result;
	if (!base.rules) return { ...result, status: "full" };
	const { owner, rules: existing, since } = base;
	const page = await step("lessons-inc-read", quick, () =>
		readOwnerChunk(db, {
			orgId,
			ownerUserId,
			before: null,
			covered: new Set(owner.covered),
		}),
	);
	const fresh = page.replies.filter((reply) => reply.occurredAt > since);
	// More new decisions than one chunk: the whole history is due.
	if (fresh.length === page.replies.length && page.next)
		return { ...result, status: "full" };
	result.replies = fresh.length;
	if (fresh.length === 0 && base.settled === owner.signature.settled)
		return result;
	await step("lessons-inc-hold-corrections", quick, async () => {
		const corrections = fresh.filter((r) =>
			/\b(?:never|instead|stop|not|correction)\b/i.test(r.text),
		);
		for (const row of await ownerLessons(db, orgId, ownerUserId)) {
			if (!isReplaceableLesson(row)) continue;
			if (
				(storedRules(row) ?? []).some((rule) =>
					corrections.some(
						(c) =>
							c.occurredAt > rule.newestAt &&
							sharedWords(c.text, rule.rule) >= 2,
					),
				)
			)
				await holdLessonForRedistillation(
					db,
					{ organizationId: orgId },
					row.id,
					row.metadata,
				);
		}
	});
	const candidates =
		fresh.length === 0
			? []
			: await step(
					"lessons-inc-map",
					{ retries: { limit: 1, delay: "5 seconds" }, timeout: "3 minutes" },
					() => mapChunk(env, fresh),
				);
	const lessons = await step(
		"lessons-inc-merge",
		{ retries: { limit: 1, delay: "5 seconds" }, timeout: "3 minutes" },
		async () =>
			planLessons(
				ownerUserId,
				await mergeIncrementally(env, existing, candidates, owner.blocked),
			),
	);
	const written = await step("lessons-inc-write", quick, () =>
		writeOwnerLessons(db, {
			orgId,
			ownerUserId,
			lessons,
			signature: { ...owner.signature, incremental: true },
			complete: true,
		}),
	);
	return {
		...result,
		status: "updated",
		lessonsWritten: written.written,
		lessonsKept: written.kept,
		lessonsSuperseded: written.superseded,
	};
}
