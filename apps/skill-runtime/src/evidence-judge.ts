import type { DbClient } from "@tedix/db/client";
import { skillRuntimeDb } from "./db";
import { EVIDENCE_JUDGE_SESSION_PREFIX } from "@tedix/api-contract/utils/runtime-identity";
import { sha256HexSafe } from "@tedix/db/queries/artifact-writes";
import { recordArtifactOnceForRun } from "./artifact-immutability";
import { logEvidenceFailure } from "./control-log";
import { listSkillRunArtifactInlineContent } from "./db-artifacts";
import type { EvidenceBridgeEnv } from "./evidence";
import {
	EVIDENCE_JUDGE_METHOD,
	EVIDENCE_JUDGE_NAMESPACE,
	EVIDENCE_SCHEMA_VERSION,
	type EvidenceItem,
	evidenceArtifactPath,
	JUDGE_ERROR_SEAL_CHARS,
	JUDGE_PROMPT_SEAL_CHARS,
	JUDGE_REPLY_SEAL_CHARS,
	JUDGE_SPAN_MAX_CHARS,
	judgeExchangeArtifactPath,
} from "./evidence-core";
import {
	buildJudgePrompt,
	type EntailmentJudge,
	type EntailmentJudgeItem,
	type EntailmentJudgeResult,
	type EntailmentVerdict,
	JUDGE_PROMPT_VERSION,
	sealedVerdict,
} from "./evidence-entailment";
import { callMcpTool } from "./mcp-bridge";
import type { McpBridgeProps } from "./mcp-bridge-types";
import type { WorkflowMcpCallContext } from "./workflow-identity";

/** Recorded on every sealed verdict so a run says which judge decided it. */
export const JUDGE_LABEL = `${EVIDENCE_JUDGE_NAMESPACE}.${EVIDENCE_JUDGE_METHOD}`;

/**
 * Ask the platform's own model path for a strict-JSON three-way verdict on each
 * (claim, passage) pair.
 *
 * This goes through the same `callMcpTool` gate as every other platform call,
 * so the judge inherits the capability check, the tool-call receipt, and the
 * idempotency identity — and needs no vendor credential of its own. The direct
 * Gemini path this replaced resolved 0/11 verdicts in production because the
 * configured key was invalid, and the failure was invisible: entailment
 * silently degraded to exact-match-only.
 *
 * Every call is SEALED before its verdicts are used: prompt version, prompt
 * hash, the raw reply, and the parsed spans with their check results land in an
 * immutable artifact. The judge's MCP calls leave no tool-call receipt (receipts
 * are written by the tenant dispatch proxy, not by `callMcpTool`), so without
 * this the single pass that decides whether a claim is grounded would be the one
 * unauditable step in the run. A verification pass nobody can inspect is not
 * evidence — it is another assertion.
 */
export function createMcpJudge(
	env: EvidenceBridgeEnv,
	props: McpBridgeProps,
	runId: string,
	workflow: WorkflowMcpCallContext,
	onError: (error: unknown) => void,
): EntailmentJudge {
	let calls = 0;
	return async (
		items: EntailmentJudgeItem[],
	): Promise<EntailmentJudgeResult> => {
		const prompt = buildJudgePrompt(items);
		const promptHash = (await sha256HexSafe(prompt)) ?? "nohash";
		const call = ++calls;
		const exchangePath = judgeExchangeArtifactPath(call, promptHash);
		const seal = (fields: Record<string, unknown>) =>
			sealJudgeExchange(env, runId, exchangePath, {
				schemaVersion: EVIDENCE_SCHEMA_VERSION,
				call,
				judge: JUDGE_LABEL,
				promptVersion: JUDGE_PROMPT_VERSION,
				promptHash,
				promptChars: prompt.length,
				promptTruncated: prompt.length > JUDGE_PROMPT_SEAL_CHARS,
				prompt: prompt.slice(0, JUDGE_PROMPT_SEAL_CHARS),
				items: items.map((item) => item.id),
				...fields,
			});

		let raw = "";
		let modelIdentity: { provider: string; model: string } | null = null;
		try {
			const result = await callMcpTool(env, props, {
				namespace: EVIDENCE_JUDGE_NAMESPACE,
				method: EVIDENCE_JUDGE_METHOD,
				args: {
					// Fresh single-use session per batch, under the SHARED blind-
					// verification prefix: no prior conversation, and the runtime
					// recognizes the key and injects no accumulated belief (compiled
					// directives / brain digest) and learns nothing from the turn. See
					// `isBlindVerificationSession` — a judge that reads its own memory
					// is not a judge.
					// `call` (the per-invocation counter already used to seal the
					// exchange) is part of both ids. Without it the reliability
					// ladder's retry reused the identical client_request_id — so a
					// "retry" was a durable-dedup echo of the failed call, never a
					// fresh sample (reused ids return pending/null or replay an older
					// run's verdicts verbatim). Reusing the session would also let a retry see the
					// earlier exchange — attempts must be independent asks. The
					// blind prefix is preserved.
					session_key: `${EVIDENCE_JUDGE_SESSION_PREFIX}${runId}:c${call}:${items.map((i) => i.id).join(",")}`,
					text: prompt,
					client_request_id: `evidence-judge:${runId}:c${call}:${items.map((i) => i.id).join(",")}`,
				},
				workflow,
			});
			raw = extractAssistantText(result);
			modelIdentity = extractModelIdentity(result);
		} catch (error) {
			// Never swallow: a judge that cannot be reached must be loud, or
			// grounding quietly collapses to exact-match-only and every paraphrase
			// reads as unsupported. That is precisely how the Gemini path hid an
			// invalid API key through a full production run.
			const message = error instanceof Error ? error.message : String(error);
			onError(error);
			// An unreachable judge belongs in the record too: a run must be able to
			// show that nothing decided this, rather than showing nothing at all.
			await seal({
				error: message.slice(0, JUDGE_ERROR_SEAL_CHARS),
				reply: null,
				verdicts: null,
			});
			return {
				verdicts: null,
				promptVersion: JUDGE_PROMPT_VERSION,
				promptHash,
			};
		}

		const verdicts = parseJudgeVerdicts(raw);
		await seal({
			modelIdentity,
			reply: raw.slice(0, JUDGE_REPLY_SEAL_CHARS),
			replyChars: raw.length,
			replyTruncated: raw.length > JUDGE_REPLY_SEAL_CHARS,
			parsed: verdicts !== null,
			// The verdicts AS PARSED, each stamped with whether its span survived the
			// check against the passage this judge was actually shown. This is the row
			// a reviewer reads to watch a judge overreach and get caught.
			verdicts:
				verdicts?.map((verdict) => sealedVerdict(verdict, items)) ?? null,
		});
		return {
			verdicts,
			promptVersion: JUDGE_PROMPT_VERSION,
			promptHash,
			exchangePath,
		};
	};
}

/** Read the additive blind-judge identity from a direct or wrapped MCP result. */
function extractModelIdentity(
	result: unknown,
): { provider: string; model: string } | null {
	const payload = (result ?? {}) as Record<string, unknown>;
	const inner = (payload.result ?? payload) as Record<string, unknown>;
	const candidate = (inner.model_identity ?? payload.model_identity) as
		| Record<string, unknown>
		| undefined;
	const provider = candidate?.provider;
	const model = candidate?.model;
	return typeof provider === "string" &&
		provider.trim() &&
		typeof model === "string" &&
		model.trim()
		? { provider, model }
		: null;
}

/**
 * Persist one judge exchange. Immutable (first writer wins, like every other
 * sealed record) and best-effort: sealing is an audit duty, not a gate. A failed
 * artifact write must not turn a resolved verdict into an unsupported one — that
 * would let a storage wobble silently degrade grounding, which is the exact
 * failure class this primitive exists to remove.
 */
async function sealJudgeExchange(
	env: EvidenceBridgeEnv,
	runId: string,
	path: string,
	value: Record<string, unknown>,
): Promise<void> {
	try {
		await recordArtifactOnceForRun(
			skillRuntimeDb(),
			runId,
			{ path, value, outcome: value.error ? "failure" : "success" },
			env.SKILL_ARTIFACTS,
		);
	} catch (error) {
		logEvidenceFailure("evidence.judge_exchange_seal_failed", error, runId);
	}
}

/** Pull the assistant text out of whatever shape run_tedi_turn returns. */
function extractAssistantText(result: unknown): string {
	const payload = (result ?? {}) as Record<string, unknown>;
	const inner = (payload.result ?? payload) as Record<string, unknown>;
	const assistant = (inner.assistant ?? {}) as Record<string, unknown>;
	const candidates = [assistant.content, inner.text, inner.reply, payload.text];
	for (const candidate of candidates) {
		if (typeof candidate === "string" && candidate.trim()) return candidate;
	}
	return "";
}

/**
 * Tolerate fenced/wrapped JSON; a malformed verdict set is null, never a guess.
 *
 * Fields are copied out one by one and bounded here — a judge's `span` is
 * untrusted input on the way to a string match, and it is the only field that
 * can be long. Everything unrecognized is dropped.
 */
function parseJudgeVerdicts(raw: string): EntailmentVerdict[] | null {
	if (!raw.trim()) return null;
	let text = raw.trim();
	const fenced = /^```(?:json)?\s*([\s\S]*?)```$/.exec(text);
	if (fenced?.[1]) text = fenced[1];
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start >= 0 && end > start) text = text.slice(start, end + 1);
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return null;
	}
	const verdicts = (parsed as { verdicts?: unknown }).verdicts;
	if (!Array.isArray(verdicts)) return null;
	return verdicts.flatMap((entry) => {
		if (!entry || typeof entry !== "object") return [];
		const record = entry as Record<string, unknown>;
		if (typeof record.id !== "string" || typeof record.label !== "string") {
			return [];
		}
		return [
			{
				id: record.id.slice(0, 200),
				label: record.label,
				...(typeof record.reason === "string"
					? { reason: record.reason.slice(0, 400) }
					: {}),
				// A prefix of a span that occurs in the passage still occurs in the
				// passage, so bounding here cannot turn a real span into a rejected one.
				...(typeof record.span === "string"
					? { span: record.span.slice(0, JUDGE_SPAN_MAX_CHARS) }
					: {}),
			},
		];
	});
}

export async function mapWithConcurrency<T, R>(
	items: T[],
	limit: number,
	fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const out = new Array<R>(items.length);
	let cursor = 0;
	const workers = Array.from(
		{ length: Math.min(limit, items.length) },
		async () => {
			while (cursor < items.length) {
				const index = cursor++;
				out[index] = await fn(items[index] as T, index);
			}
		},
	);
	await Promise.all(workers);
	return out;
}

/** Read the sealed evidence records for a set of ids. Host-side authority. */
export async function readSealedEvidence(
	db: DbClient,
	runId: string,
	ids: string[],
	bucket?: R2Bucket,
): Promise<Map<string, EvidenceItem>> {
	const out = new Map<string, EvidenceItem>();
	if (ids.length === 0) return out;
	const paths = ids.map(evidenceArtifactPath);
	const rows = await listSkillRunArtifactInlineContent(
		db,
		runId,
		paths,
		bucket,
	);
	for (const row of rows) {
		if (!row.content_inline) continue;
		try {
			const item = JSON.parse(row.content_inline) as EvidenceItem;
			if (item && typeof item.id === "string") out.set(item.id, item);
		} catch {
			// A corrupt record is not evidence. Leaving it out means the claim it
			// backs reads as ungrounded, which is the safe direction.
		}
	}
	return out;
}
