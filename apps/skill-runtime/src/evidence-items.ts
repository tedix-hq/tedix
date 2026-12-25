import type { DbClient } from "@tedix/db/client";
import { skillRuntimeDb } from "./db";
import type * as z from "zod";
import { logSkillRuntimeWarning } from "./control-log";
import { getSkillRunArtifactInlineContent } from "./db-artifacts";
import type { EvidenceBridgeEnv, EvidenceBridgeProps } from "./evidence";
import {
	type ClaimInput,
	EVIDENCE_SCHEMA_VERSION,
	type EvidenceItem,
	evaluateGroundingPolicy,
	GROUNDING_POLICY_PATH,
	GROUNDING_SUMMARY_PATH,
	type GroundingPolicySnapshot,
	type GroundingPolicyVerdict,
	type GroundingSummary,
	scoreGrounding,
} from "./evidence-core";
import {
	JUDGE_PROMPT_VERSION,
	type ResolvedEntailment,
} from "./evidence-entailment";
import { readSealedEvidence } from "./evidence-judge";
import {
	type EvidenceInputSchema,
	ScoreRequestSchema,
} from "./evidence-requests";

interface ScrapedPage {
	markdown: string;
	fetchedAt: string;
	sha256: string | null;
	error: string | null;
}

/**
 * Assemble the verdict. Fail-soft and conservative in every branch: a failed
 * scrape, an empty page, an absent judge, and a judge that never answered all
 * land on `unsupported`. Grounding is under-counted, never over-counted.
 */
export function buildEvidenceItem(input: {
	entry: {
		id: string;
		digest: string;
		subjectId: string | null;
		input: z.infer<typeof EvidenceInputSchema>;
	};
	page: ScrapedPage | undefined;
	exact: boolean;
	judged: boolean;
	verdict: ResolvedEntailment | undefined;
	judgeAvailable: boolean;
	model: string;
}): EvidenceItem {
	const { entry, page, exact, judged, verdict, judgeAvailable, model } = input;
	const base = {
		id: entry.id,
		subjectId: entry.subjectId,
		url: entry.input.url,
		title: entry.input.title ?? null,
		publishedDate: entry.input.publishedDate ?? null,
		quote: entry.input.quote,
		claim: entry.input.claim ?? entry.input.quote,
		sha256: page?.sha256 ?? null,
		fetchedAt: page?.fetchedAt ?? null,
		digest: entry.digest,
	};

	if (!page || page.error) {
		return {
			...base,
			status: "unsupported",
			reason: "scrape_failed",
			verified: false,
			stage: "none",
			judge: null,
		};
	}
	if (!page.markdown) {
		return {
			...base,
			status: "unsupported",
			reason: "scrape_empty",
			verified: false,
			stage: "none",
			judge: null,
		};
	}
	if (exact) {
		return {
			...base,
			status: "attributable",
			reason: "exact_quote_found",
			verified: true,
			stage: "exact",
			judge: null,
		};
	}
	if (!judged) {
		return {
			...base,
			status: "unsupported",
			reason: "quote_missing",
			verified: false,
			stage: "none",
			judge: null,
		};
	}
	if (!verdict) {
		return {
			...base,
			status: "unsupported",
			reason: judgeAvailable ? "entailment_unavailable" : "judge_unavailable",
			verified: false,
			stage: "entailment",
			judge: null,
		};
	}
	// `verdict.status` is already the POST-CHECK status: an `attributable` label
	// whose span did not occur in the passage arrives here as `unsupported`
	// (`judge_span_missing` / `judge_span_unverified`). The judge's raw label is
	// still recorded — an overreach that got caught is worth keeping — but it can
	// no longer set `verified`.
	return {
		...base,
		status: verdict.status,
		reason: verdict.reason,
		verified: verdict.status === "attributable",
		stage: "entailment",
		judge: {
			label: verdict.label,
			...(verdict.judgeReason ? { reason: verdict.judgeReason } : {}),
			model,
			recovery: verdict.recovery,
			spanVerified: verdict.spanVerified,
			// The sentence a user can be shown as "here is what backs this claim".
			...(verdict.span ? { span: verdict.span } : {}),
			promptVersion: verdict.promptVersion ?? JUDGE_PROMPT_VERSION,
			...(verdict.promptHash ? { promptHash: verdict.promptHash } : {}),
			...(verdict.exchangePath ? { exchangePath: verdict.exchangePath } : {}),
		},
	};
}

/**
 * Grounding-policy enforcement, run by the dispatcher after the tenant workflow
 * returns. Warns, never fails: hard-failing a run for a missing grounding
 * receipt would break every skill authored before this primitive, and a run that
 * did real work should not be destroyed to punish a missing call. The verdict is
 * durable evidence at `evidence/policy.json`, so an ungrounded run is visible to
 * the dashboard and API without being unrecoverable.
 */
export async function enforceGroundingPolicy(input: {
	db: DbClient;
	organizationId: string;
	artifacts: R2Bucket;
	runId: string;
	policy: GroundingPolicySnapshot;
}): Promise<GroundingPolicyVerdict> {
	const content = await getSkillRunArtifactInlineContent(
		input.db,
		input.runId,
		GROUNDING_SUMMARY_PATH,
		input.artifacts,
	);

	let summary: GroundingSummary | null = null;
	if (content) {
		try {
			summary = JSON.parse(content) as GroundingSummary;
		} catch {
			summary = null;
		}
	}

	const verdict = evaluateGroundingPolicy(input.policy, summary);
	if (verdict.verdict === "warn") {
		logSkillRuntimeWarning("evidence.grounding_policy_warning", {
			runId: input.runId,
			policyCode: verdict.code,
			causalGroundingScore: verdict.causalGroundingScore,
			minCausalScore: input.policy.minCausalScore,
		});
	}

	// The policy verdict is re-evaluated per epoch (an operator restart must be
	// able to clear a warning), so this path is a normal upsert — unlike the
	// evidence records and the grounding summary, which are sealed.
	const { recordRunArtifact } =
		await import("@tedix/db/queries/artifact-writes");
	await recordRunArtifact(
		skillRuntimeDb(input.db),
		{ organizationId: input.organizationId },
		{
			runId: input.runId,
			path: GROUNDING_POLICY_PATH,
			value: { ...verdict, schemaVersion: EVIDENCE_SCHEMA_VERSION },
			outcome: verdict.verdict === "warn" ? "failure" : "success",
		},
		input.artifacts,
	);
	return verdict;
}

export async function scoreEvidence(
	env: EvidenceBridgeEnv,
	props: EvidenceBridgeProps,
	payload: unknown,
): Promise<GroundingSummary> {
	const parsed = ScoreRequestSchema.safeParse(payload);
	if (!parsed.success) {
		throw new Error(
			`EVIDENCE_INVALID_REQUEST: ${JSON.stringify(parsed.error.issues)}`,
		);
	}
	const { runId } = props;
	const claims: ClaimInput[] = parsed.data.claims;
	const ids = [
		...new Set([
			...claims.flatMap((claim) => claim.evidenceIds),
			...(parsed.data.evidence ?? []).map((item) => item.id),
		]),
	];
	const sealed = await readSealedEvidence(
		skillRuntimeDb(),
		runId,
		ids,
		env.SKILL_ARTIFACTS,
	);
	const summary = scoreGrounding({
		claims,
		evidence: [...sealed.values()],
	});

	// The summary is an UPSERT, not a seal — deliberately unlike the per-item
	// verdicts and judge exchanges, which stay first-write-wins. The summary is
	// a computed rollup of those sealed records plus this epoch's claims, and
	// the dispatcher's policy evaluation reads this row. Sealing it run-scoped
	// (the original behavior) made restarts judge the wrong epoch in both
	// directions: a restarted run whose new epoch genuinely grounded still
	// read epoch 0's failing summary (unclearable under enforce:"fail"), and a
	// restarted run whose new epoch degraded still read epoch 0's passing one
	// (a silent violation). Policy verdicts move per epoch; the summary they
	// are computed from must move with them. Tamper-evidence is not weakened:
	// the underlying verdicts remain sealed and content-addressed.
	const { coreDb } = await import("@tedix/db/core-store/scope");
	const { recordRunArtifact } =
		await import("@tedix/db/queries/artifact-writes");
	await recordRunArtifact(
		coreDb(env),
		{ organizationId: props.mcp.orgId },
		{
			runId,
			path: GROUNDING_SUMMARY_PATH,
			value: summary,
			outcome: summary.causalGroundingScore < 1 ? "failure" : "success",
		},
		env.SKILL_ARTIFACTS,
	);
	console.log(
		JSON.stringify({
			service: "skill-runtime",
			event: "evidence.scored",
			runId,
			evidenceItems: summary.evidenceItems,
			attributableItems: summary.attributableItems,
			causalClaims: summary.causalClaims,
			causalGroundingScore: summary.causalGroundingScore,
		}),
	);
	return summary;
}
