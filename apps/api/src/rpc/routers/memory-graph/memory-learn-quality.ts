import type { InferSchemaOutput, ProcedureContract } from "@orpc/server";
import type { memoryGraphContract } from "@tedix/api-contract/contracts/memory-graph";
import { createEdge } from "@tedix/db/queries/memory-graph/edges";
import { getFactsByIds } from "@tedix/db/queries/memory-graph/facts";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import {
	evaluateMemoryQuality,
	memoryQualityDisposition,
	shouldEvaluateAfterTurnMemory,
} from "../../../services/jev-memory-quality";
import {
	resolveMemoryJudgmentRoute,
	type MemoryJudgmentRoute,
} from "../../../services/jev-memory-policy";
import { episodeTraceId } from "../../episode-trace";
import { ErrorCodes, createError } from "../../orpc";
import type { OrgContext } from "../../org-scope";

/**
 * The after-turn bridge sends multiple waves of writes under one deadline.
 * Bound the optional policy lookup and judgment together so each wave still
 * has time to save its facts. An overrun uses the existing unavailable verdict.
 */
export const MEMORY_LEARN_INLINE_JUDGMENT_MS = 2_000;

type LearnQualityInput = {
	factId: string;
	content: string;
	sourceEvidence: string;
	source: string | null;
	producer: unknown;
	factTediId: string | null;
	forwardedTediId: string | null;
};

function judgeMemoryQuality(
	context: OrgContext,
	input: LearnQualityInput,
	route: MemoryJudgmentRoute,
	signal?: AbortSignal,
) {
	return evaluateMemoryQuality({
		fact: input.content,
		evidence: input.sourceEvidence,
		db: context.db,
		env: context.env,
		context: {
			organizationId: context.organizationId,
			tediId: input.factTediId ?? undefined,
			runId: episodeTraceId(context.headers) ?? undefined,
		},
		route,
		...(signal ? { signal } : {}),
	});
}

// Only the trusted runtime bridge supplies the observed turn. The generated
// fact never grounds itself, and the verdict can only restrict memory use.
export async function resolveInlineMemoryQuality(
	context: OrgContext,
	input: LearnQualityInput,
) {
	if (
		!input.sourceEvidence.trim() ||
		!shouldEvaluateAfterTurnMemory({
			source: input.source,
			producer: input.producer,
			authType: context.authType,
			forwardedTediId: input.forwardedTediId,
		})
	)
		return { route: null, quality: null };

	const orgId = context.organizationId;
	const budget = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const unavailable = {
		route: null,
		quality: memoryQualityDisposition("unavailable"),
	};
	const stopped = new Promise<typeof unavailable>((resolve) => {
		timer = setTimeout(() => {
			budget.abort();
			resolve(unavailable);
		}, MEMORY_LEARN_INLINE_JUDGMENT_MS);
	});
	const judgment = (async () => {
		const route = await resolveMemoryJudgmentRoute(
			context.db,
			orgId,
			"memoryQuality",
		);
		if (budget.signal.aborted) return unavailable;
		if (route?.mode !== "enforce") return { route, quality: null };
		const verdict = await judgeMemoryQuality(
			context,
			input,
			route,
			budget.signal,
		);
		return { route, quality: memoryQualityDisposition(verdict) };
	})();
	try {
		return await Promise.race([judgment, stopped]);
	} catch (error) {
		console.warn("[memory.learn] memory quality judgment failed", {
			orgId,
			factId: input.factId,
			exception: safeExceptionTopology(error),
		});
		return unavailable;
	} finally {
		clearTimeout(timer);
	}
}

export function logShadowMemoryQuality(
	context: OrgContext,
	input: LearnQualityInput,
	route: MemoryJudgmentRoute,
) {
	const orgId = context.organizationId;
	const factId = input.factId;
	return judgeMemoryQuality(context, input, route)
		.then((verdict) =>
			console.info("[memory.learn] memory quality shadow verdict", {
				orgId,
				factId,
				verdict,
				wouldRestrict: memoryQualityDisposition(verdict).restrict,
				model: route.model,
			}),
		)
		.catch((error) =>
			console.warn("[memory.learn] memory quality shadow judgment failed", {
				orgId,
				factId,
				exception: safeExceptionTopology(error),
			}),
		);
}

type RelatedFacts =
	typeof memoryGraphContract.learn extends ProcedureContract<
		infer Input,
		infer _Output,
		infer _Errors
	>
		? NonNullable<InferSchemaOutput<Input>["relatedTo"]>
		: never;

export async function validateRelatedLearnFacts(
	context: OrgContext,
	relatedTo: RelatedFacts,
) {
	const targetIds = [...new Set(relatedTo.map((rel) => rel.factId))];
	const targets = await getFactsByIds(
		context.db,
		{ organizationId: context.organizationId },
		targetIds,
	);
	const reachable = new Set(targets.map((fact) => fact.id));
	const missing = targetIds.filter((id) => !reachable.has(id));
	if (missing.length > 0) {
		throw createError(
			ErrorCodes.NOT_FOUND,
			`Related fact not found: ${missing.join(", ")}`,
		);
	}
}

export async function linkRelatedLearnFacts(
	context: OrgContext,
	factId: string,
	relatedTo: RelatedFacts,
) {
	const edges = [];
	for (const rel of relatedTo) {
		const edge = await createEdge(
			context.db,
			{ organizationId: context.organizationId },
			{
				id: crypto.randomUUID(),
				sourceFactId: factId,
				targetFactId: rel.factId,
				relationType: rel.relationType,
				strength: 0.8,
				context: rel.context ?? null,
			},
		);
		edges.push(edge);
	}
	return edges;
}
