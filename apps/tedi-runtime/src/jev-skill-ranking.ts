import {
	RankSkillsInputSchema,
	type RankSkillsInput,
	type RankSkillsOutput,
} from "@tedix/api-contract/schemas/jev";
import { RpcCallError } from "@tedix/api-client/internal";
import {
	selectRetrievedSkillCandidates,
	selectRetrievedSkills,
	type SelectRetrievedSkillsOptions,
} from "@tedix/context-core/skill-retrieval";
import type {
	RetrievableSkill,
	RetrievedSkillMatch,
} from "@tedix/context-core/skill-retrieval-types";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";

/** The Jev settings timeout is at most 5 s; a slower route returns the baseline order. */
export const JEV_SKILL_RANKING_DEADLINE_MS = 5000;
/**
 * The deadline timer cannot fire much later than its deadline unless the isolate
 * was held by synchronous work (Workers' clock only advances on I/O, so that
 * work also lands in `elapsedMs`). Past this margin a timeout is a stall.
 */
const STALL_MARGIN_MS = 500;
/** A refused organization skips ranking for this long, so a billing reset resumes it soon. */
const BILLING_REFUSAL_SKIP_MS = 10 * 60_000;
const BILLING_REFUSAL_MAX_ENTRIES = 1000;
const billingRefusedUntil = new Map<string, number>();

/** Optional service seam. Never broadens eligibility or the existing prompt top-K. */
export async function selectSkillsWithJev(input: {
	skills: readonly RetrievableSkill[];
	query: string;
	options?: SelectRetrievedSkillsOptions;
	onExecutionAttempts?: (
		receipt: Pick<RankSkillsOutput, "executionAttempts" | "usagePersistence">,
	) => Promise<void>;
	runId?: string | null;
	/** Scopes the billing-refusal skip, for example the tedi ID. */
	refusalKey?: string;
	deadlineMs?: number;
	rank?: (
		input: Omit<RankSkillsInput, "tediId">,
		signal: AbortSignal,
	) => Promise<RankSkillsOutput>;
}): Promise<RetrievedSkillMatch[]> {
	const baseline = selectRetrievedSkills(
		input.skills,
		input.query,
		input.options,
	);
	const query = input.query.slice(0, 2000);
	// The route answers 400 to a request outside its schema, e.g. a long runId.
	if (
		!input.rank ||
		!input.runId ||
		baseline.length === 0 ||
		!RankSkillsInputSchema.shape.runId.safeParse(input.runId).success ||
		!RankSkillsInputSchema.shape.query.safeParse(query).success
	)
		return baseline;
	const candidates = selectRetrievedSkillCandidates(input.skills, input.query, {
		...input.options,
		topK: 40,
	});
	if (candidates.length <= baseline.length) return baseline;
	const refusalKey = input.refusalKey;
	if (refusalKey) {
		const until = billingRefusedUntil.get(refusalKey);
		if (until !== undefined && until > Date.now()) return baseline;
		billingRefusedUntil.delete(refusalKey);
	}
	const startedAt = Date.now();
	const deadlineMs = input.deadlineMs ?? JEV_SKILL_RANKING_DEADLINE_MS;
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const response = await Promise.race([
			input.rank(
				{
					runId: input.runId,
					query,
					skillIds: candidates.map((match) => match.skill.id),
				},
				controller.signal,
			),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					const error = new Error(
						`Jev skill ranking timed out after ${deadlineMs}ms`,
					);
					controller.abort(error);
					reject(error);
				}, deadlineMs);
			}),
		]);
		if (response.unavailable === "billing_refused" && refusalKey) {
			const now = Date.now();
			for (const [key, until] of billingRefusedUntil) {
				if (until <= now) billingRefusedUntil.delete(key);
			}
			// A concurrent refusal for the same key refreshes its insertion order.
			billingRefusedUntil.delete(refusalKey);
			billingRefusedUntil.set(refusalKey, now + BILLING_REFUSAL_SKIP_MS);
			if (billingRefusedUntil.size > BILLING_REFUSAL_MAX_ENTRIES) {
				const oldest = billingRefusedUntil.keys().next().value;
				if (oldest !== undefined) billingRefusedUntil.delete(oldest);
			}
		}
		await input.onExecutionAttempts?.({
			executionAttempts: response.executionAttempts,
			usagePersistence: response.usagePersistence,
		});
		const ids = response.skillIds;
		const byId = new Map(candidates.map((match) => [match.skill.id, match]));
		if (
			!ids ||
			ids.length !== candidates.length ||
			new Set(ids).size !== ids.length ||
			ids.some((id) => !byId.has(id))
		) {
			if (ids)
				console.warn({
					event: "jev.skill_ranking_invalid",
					reason: "invalid_id_list",
					returned: ids.length,
					expected: candidates.length,
					elapsedMs: Date.now() - startedAt,
				});
			return baseline;
		}
		return ids.slice(0, baseline.length).map((id) => byId.get(id)!);
	} catch (error) {
		const elapsedMs = Date.now() - startedAt;
		const reason = rankingFailureReason(error);
		console.warn({
			event: "jev.skill_ranking_failed",
			reason:
				reason === "timeout" && elapsedMs > deadlineMs + STALL_MARGIN_MS
					? "isolate_stalled"
					: reason,
			exception: exceptionTopology(error),
			elapsedMs,
		});
		return baseline;
	} finally {
		clearTimeout(timer);
	}
}

function rankingFailureReason(error: unknown): string {
	if (error instanceof RpcCallError) return `route_http_${error.status}`;
	if (error instanceof Error && /timed out/.test(error.message))
		return "timeout";
	return "unknown";
}
