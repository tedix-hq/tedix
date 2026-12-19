import type { SessionFeedbackCandidate } from "@tedix/api-contract/schemas/agent-session-feedback";
import { LessonEvidenceSchema } from "@tedix/api-contract/schemas/agent-session-lessons";
import type { DbClient } from "@tedix/db/client";
import {
	getLearningInteractionsByIds,
	recordLearningInteraction,
} from "@tedix/db/queries/learning-interactions";
import {
	listApprovedLessonsForComparison,
	listCurrentLessonsForComparison,
	type LessonComparisonRow,
} from "@tedix/db/queries/memory-graph/learning-feed-lessons";
import { insertSessionFeedbackLesson } from "@tedix/db/queries/memory-graph/session-feedback";
import { JevMissingRateError } from "./jev-judgment-errors";
import { observedLearningEventId } from "./learning-interaction-recorder";
import { holdLessonsForCorrection } from "./lesson-evidence";
import type { LessonNoveltyModel } from "./request-ledger-lessons";

function feedbackKey(text: string): string {
	return text
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
}

/**
 * The MCP tool call dies at 15 s. Each step gets its own budget and the whole
 * call a deadline, all below that, so a slow step is named instead of the call
 * hanging until the transport gives up.
 */
export const SESSION_FEEDBACK_BUDGET_MS = {
	loadLessons: 3_000,
	compareRules: 4_000,
	total: 9_000,
} as const;

export type SessionFeedbackStep =
	| "load_lessons"
	| "compare_rules"
	| "write_lessons";

export class SessionFeedbackStepTimeoutError extends Error {
	constructor(
		readonly step: SessionFeedbackStep,
		readonly budgetMs: number,
	) {
		super(`Session feedback step ${step} exceeded its ${budgetMs} ms budget`);
		this.name = "SessionFeedbackStepTimeoutError";
	}
}

function comparisonFailure(cause: unknown): string {
	if (typeof cause === "string") return cause;
	return cause instanceof SessionFeedbackStepTimeoutError
		? "step_timeout"
		: cause instanceof JevMissingRateError
			? "missing_rate"
			: cause instanceof SyntaxError
				? "unparseable_result"
				: `error:${cause instanceof Error ? cause.name : typeof cause}`;
}

function withBudget<T>(
	step: SessionFeedbackStep,
	budgetMs: number,
	work: Promise<T>,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new SessionFeedbackStepTimeoutError(step, budgetMs)),
			Math.max(0, budgetMs),
		);
	});
	return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export async function recordSessionFeedback(
	db: DbClient,
	scope: {
		organizationId: string;
		ownerUserId: string;
	},
	candidates: SessionFeedbackCandidate[],
	novelty: LessonNoveltyModel,
) {
	const deadline = Date.now() + SESSION_FEEDBACK_BUDGET_MS.total;
	// Nothing is saved before the comparison, and every write has a
	// deterministic id, so a timeout here or in the write step is safe to retry.
	const load = <T>(work: Promise<T>) =>
		withBudget(
			"load_lessons",
			Math.min(SESSION_FEEDBACK_BUDGET_MS.loadLessons, deadline - Date.now()),
			work,
		);
	const write = <T>(work: Promise<T>) =>
		withBudget(
			"write_lessons",
			Math.min(deadline - Date.now(), SESSION_FEEDBACK_BUDGET_MS.total),
			work,
		);
	let slowStep: { step: SessionFeedbackStep; budgetMs: number } | undefined;
	let comparisonSkipped = false;
	const skipComparison = (
		step: SessionFeedbackStep,
		startedAt: number,
		cause: unknown,
		phase?: "lesson_rows" | "source_events",
	) => {
		if (cause instanceof SessionFeedbackStepTimeoutError)
			slowStep = { step: cause.step, budgetMs: cause.budgetMs };
		// Saving feedback must not depend on the comparison; skipped candidates wait for review.
		console.warn({
			event: "session_feedback.comparison_skipped",
			step,
			phase,
			elapsedMs: Date.now() - startedAt,
			failure: comparisonFailure(cause),
			organizationId: scope.organizationId,
			candidates: candidates.length,
		});
		comparisonSkipped = true;
	};
	// Without the existing lessons nothing can be compared: every candidate is
	// saved for review instead of failing the call.
	const loadStartedAt = Date.now();
	const [existing, approved] = await load(
		Promise.all([
			listCurrentLessonsForComparison(
				db,
				{ organizationId: scope.organizationId },
				"learning-feed:",
				scope.ownerUserId,
				500,
			),
			listApprovedLessonsForComparison(
				db,
				{ organizationId: scope.organizationId },
				"learning-feed:",
				{ viewerUserId: scope.ownerUserId },
			),
		]),
	).catch((cause: unknown) => {
		skipComparison("load_lessons", loadStartedAt, cause, "lesson_rows");
		return [[], []] as [LessonComparisonRow[], LessonComparisonRow[]];
	});
	const repository = candidates[0]?.repository ?? "general";
	const normalizeRepo = (value: string) =>
		value
			.trim()
			.toLowerCase()
			.replace(/^[a-z+]+:\/\//, "")
			.replace(/^[^@/]+@([^:/]+):/, "$1/")
			.replace(/^[^@/]+@/, "")
			.replace(/[?#].*$/, "")
			.replace(/\.git$/, "")
			.replace(/\/+$/, "");
	const comparison: LessonComparisonRow[] = [
		...new Map([...existing, ...approved].map((row) => [row.id, row])).values(),
	].filter((row) => {
		const feed = row.metadata?.learningFeed;
		const stored =
			feed && typeof feed === "object" && !Array.isArray(feed)
				? feed.scope
				: undefined;
		const repo =
			stored && typeof stored === "object" && !Array.isArray(stored)
				? stored.repo
				: undefined;
		return (
			typeof repo !== "string" ||
			repo === "general" ||
			normalizeRepo(repo) === normalizeRepo(repository) ||
			normalizeRepo(repository).endsWith(`/${normalizeRepo(repo)}`) ||
			normalizeRepo(repo).endsWith(`/${normalizeRepo(repository)}`)
		);
	});
	const lessons: Array<{
		id: string;
		text: string;
		status: "confirmed" | "pending" | "duplicate";
	}> = [];
	const sourceLoadStartedAt = Date.now();
	const sourceEvents =
		!comparisonSkipped && candidates.some((c) => c.sourceFile && c.sourceHash)
			? await load(
					getLearningInteractionsByIds(
						db,
						scope.organizationId,
						comparison.flatMap((row) => {
							const feed = row.metadata?.learningFeed;
							const evidence = LessonEvidenceSchema.safeParse(
								feed && typeof feed === "object" && !Array.isArray(feed)
									? feed.evidence
									: undefined,
							);
							return evidence.success
								? evidence.data.sources
										.filter((source) => source.kind === "correction")
										.map((source) => source.id)
								: [];
						}),
					),
				).catch((cause: unknown) => {
					skipComparison(
						"load_lessons",
						sourceLoadStartedAt,
						cause,
						"source_events",
					);
					return [];
				})
			: [];
	const sourceMatch = (candidate: SessionFeedbackCandidate) => {
		if (!candidate.sourceFile || !candidate.sourceHash) return undefined;
		const event = sourceEvents.find(
			(event) =>
				event.actorType === "user" &&
				event.actorId === scope.ownerUserId &&
				event.surface === "agent_session_feedback" &&
				event.metadata?.sourceFile === candidate.sourceFile &&
				event.metadata?.sourceHash === candidate.sourceHash &&
				comparison.some((row) => row.id === event.targetId),
		);
		return event
			? comparison.find((row) => row.id === event.targetId)
			: undefined;
	};
	const pending = candidates.filter(
		(candidate) =>
			!sourceMatch(candidate) &&
			!comparison.some(
				(row) => feedbackKey(row.content) === feedbackKey(candidate.text),
			),
	);
	let novel: number[] = [];
	let review: number[] = [];
	if (pending.length && comparisonSkipped) {
		novel = pending.map((_, index) => index);
	} else if (pending.length) {
		const compareStartedAt = Date.now();
		let result: unknown;
		let failure: unknown;
		try {
			const raw = await withBudget(
				"compare_rules",
				Math.min(
					SESSION_FEEDBACK_BUDGET_MS.compareRules,
					deadline - Date.now(),
				),
				novelty(
					JSON.stringify({
						existing: comparison.map((row) => row.content),
						candidates: pending.map((candidate, index) => ({
							index,
							rule: candidate.text,
						})),
					}),
				),
			);
			result = JSON.parse(raw ?? "null");
			if (
				!result ||
				typeof result !== "object" ||
				!("novel" in result) ||
				!Array.isArray(result.novel) ||
				result.novel.some(
					(i) => !Number.isInteger(i) || i < 0 || i >= pending.length,
				)
			)
				failure = "malformed_result";
		} catch (cause) {
			failure = cause;
		}
		if (failure !== undefined) {
			skipComparison("compare_rules", compareStartedAt, failure);
			novel = pending.map((_, index) => index);
		} else {
			const judged = result as { novel: number[]; review?: unknown };
			novel = judged.novel;
			if (Array.isArray(judged.review))
				review = judged.review.filter((i) => Number.isInteger(i));
		}
	}
	for (const candidate of candidates) {
		const quote = candidate.quote.replace(/\s+/g, " ").trim();
		const repo = normalizeRepo(candidate.repository ?? "general");
		const exact =
			sourceMatch(candidate) ??
			comparison.find(
				(row) => feedbackKey(row.content) === feedbackKey(candidate.text),
			);
		if (exact) {
			lessons.push({ id: exact.id, text: exact.content, status: "duplicate" });
			continue;
		}
		if (!novel.includes(pending.indexOf(candidate))) continue;
		const identity = await observedLearningEventId(
			"session-feedback",
			scope.organizationId,
			scope.ownerUserId,
			repo,
			candidate.sourceFile && candidate.sourceHash
				? `${candidate.sourceFile}:${candidate.sourceHash}`
				: feedbackKey(candidate.text),
		);
		const hex = identity.split(":")[1]!;
		// A deterministic primary key fences concurrent hooks and retries atomically.
		const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
		const { event, duplicate } = await write(
			recordLearningInteraction(db, {
				organizationId: scope.organizationId,
				actorType: "user",
				actorId: scope.ownerUserId,
				clientEventId: identity,
				eventKind: "edited",
				scopeKind: "personal",
				scopeId: scope.ownerUserId,
				surface: "agent_session_feedback",
				targetType: "session_feedback",
				targetId: id,
				threadId: candidate.sessionKey,
				occurredAt: candidate.occurredAt,
				replayAcrossThreads: true,
				metadata: {
					answer: quote,
					scope: { repo },
					candidate: candidate.text,
					sessionKey: candidate.sessionKey,
					harness: candidate.harness,
					repository: repo,
					projectId: candidate.projectId ?? null,
					sourceFile: candidate.sourceFile ?? null,
					sourceHash: candidate.sourceHash ?? null,
				},
			}),
		);
		const confirmed =
			!comparisonSkipped &&
			candidate.kind !== "project" &&
			!review.includes(pending.indexOf(candidate));
		if (confirmed && !candidate.sourceFile)
			await write(holdLessonsForCorrection(db, event));
		// A concurrent import may already have recorded the first extraction.
		const savedText =
			typeof event.metadata?.candidate === "string"
				? event.metadata.candidate
				: candidate.text;
		const savedQuote =
			typeof event.metadata?.answer === "string"
				? event.metadata.answer
				: quote;
		const now = new Date().toISOString();
		const row = await write(
			insertSessionFeedbackLesson(db, {
				id,
				organizationId: scope.organizationId,
				content: savedText,
				factType: candidate.kind === "project" ? "technical" : "preference",
				confidence: confirmed ? 1 : 0.8,
				status: "active",
				reviewStatus: confirmed ? "confirmed" : "pending",
				usePolicy: confirmed
					? "can_use_as_instruction"
					: "requires_user_confirmation",
				memoryScope: "org",
				visibility: "private",
				priority: "active",
				topicKey: `learning-feed:feedback:${scope.ownerUserId}:${hex}`,
				source: candidate.sourceFile
					? `file://${candidate.sourceFile}`
					: `conversation://${candidate.sessionKey}`,
				sourceSessionId: candidate.sessionKey,
				createdAt: now,
				updatedAt: now,
				metadata: {
					learningFeed: {
						ownerUserId: scope.ownerUserId,
						producer: "session-feedback",
						scope: { repo, harness: "general", topic: "general" },
						projectId: candidate.projectId ?? null,
						sourceHarness: candidate.harness,
						lastEventAt: candidate.occurredAt,
						evidence: {
							version: 1,
							sources: [
								{ kind: "correction", id: event.id, quote: savedQuote },
							],
							supportCount: 1,
							state: "live",
						},
					},
				},
			}),
		);
		comparison.push({
			id: row.id,
			content: row.content,
			metadata: row.metadata,
		});
		if (candidate.sourceFile && candidate.sourceHash) sourceEvents.push(event);
		lessons.push({
			id: row.id,
			text: row.content,
			status:
				duplicate && event.threadId !== candidate.sessionKey
					? "duplicate"
					: row.reviewStatus === "confirmed"
						? "confirmed"
						: "pending",
		});
	}
	return { lessons, ...(slowStep ? { slowStep } : {}) };
}
