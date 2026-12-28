/**
 * Evidence bridge for tenant skill workflows — `env.EVIDENCE`.
 *
 * Tenant workflows supply URLs and quotes. The platform Worker fetches pages
 * through MCP under its own capability manifest, digests the scraped bytes
 * with the same `sha256Hex` as ArtifactBridge, and seals the exact-match and
 * entailment verdicts. `score()` reads those sealed verdicts by id, so a
 * tenant-supplied `verified: true` has no effect.
 *
 * @see evidence-entailment.ts for the judge ladder and evidence-core.ts for scoring.
 */

import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { skillRuntimeDb } from "./db";
import { WorkerEntrypoint } from "cloudflare:workers";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { sha256HexSafe } from "@tedix/db/queries/artifact-writes";
import { recordArtifactOnceForRun } from "./artifact-immutability";
import { contentFreeException } from "@tedix/worker-kit/content-free-exception";
import {
	logEvidenceFailure,
	logEvidenceJudgeSummary,
	logSkillRuntimeWarning,
} from "./control-log";
import {
	buildCalibrationResults,
	type CalibrationSummary,
} from "./evidence-calibration";
import {
	EVIDENCE_SCHEMA_VERSION,
	EVIDENCE_SCRAPE_METHOD,
	EVIDENCE_SCRAPE_NAMESPACE,
	type EvidenceItem,
	evidenceArtifactPath,
	evidenceItemDigestInput,
	evidenceItemId,
	exactQuoteMatch,
	extractScrapedMarkdown,
	type GroundingSummary,
	PASSAGE_WINDOW_CHARS,
	PLATFORM_EVIDENCE_MANIFEST,
	type ResearchCacheRead,
	readResearchCache,
	researchCachePath,
	selectCitedPassage,
	writeResearchCache,
} from "./evidence-core";
import {
	type EntailmentJudgeItem,
	JUDGE_PROMPT_VERSION,
	type ResolvedEntailment,
	runEntailmentJudge,
} from "./evidence-entailment";
import { buildEvidenceItem, scoreEvidence } from "./evidence-items";
import {
	createMcpJudge,
	JUDGE_LABEL,
	mapWithConcurrency,
	readSealedEvidence,
} from "./evidence-judge";
import {
	CacheGetRequestSchema,
	CachePutRequestSchema,
	CalibrateRequestSchema,
	VerifyRequestSchema,
} from "./evidence-requests";
import { callMcpTool } from "./mcp-bridge";
import type { McpBridgeProps } from "./mcp-bridge-types";
import type { WorkflowMcpCallContext } from "./workflow-identity";

const SCRAPE_CONCURRENCY = 4;

export interface EvidenceBridgeEnv extends CoreStoreEnv {
	SKILL_ARTIFACTS: R2Bucket;
	MCP_SERVICE: Fetcher;
}

export interface EvidenceBridgeProps {
	runId: string;
	/**
	 * The skill this run belongs to. Host-trusted, and the only scope key the
	 * research cache prefixes with — a tenant supplies just the key suffix, so it
	 * can never address another skill's cache.
	 */
	skillId: string;
	/** MCP routing/identity for the platform-owned scrape + judge calls. */
	mcp: McpBridgeProps;
}

export class EvidenceBridge extends WorkerEntrypoint<
	EvidenceBridgeEnv,
	EvidenceBridgeProps
> {
	private withStore<T>(fn: () => T | Promise<T>): Promise<T> {
		return import("@tedix/db/core-store/scope").then(({ withCoreStore }) =>
			withCoreStore(this.env, fn, (promise) => this.ctx.waitUntil(promise)),
		);
	}

	/**
	 * Verify each cited source against the page it points at.
	 *
	 * Ids are `e1, e2, …` in input order, so they are identical on every retry
	 * of the step that produced them. A sealed record for an id whose content
	 * digest matches is reused verbatim (retries never re-scrape, and never
	 * re-litigate a verdict). A sealed record whose digest DIFFERS means a later
	 * `verify()` call reached the same ordinal with a different source — that
	 * item gets a digest-suffixed id rather than silently inheriting the earlier
	 * item's verdict.
	 */
	async verify(payload: unknown): Promise<EvidenceItem[]> {
		return this.withStore(() => this.verifyInner(payload));
	}

	private async verifyInner(payload: unknown): Promise<EvidenceItem[]> {
		const parsed = VerifyRequestSchema.safeParse(payload);
		if (!parsed.success) {
			throw new Error(
				`EVIDENCE_INVALID_REQUEST: ${JSON.stringify(parsed.error.issues)}`,
			);
		}
		const { runId } = this.ctx.props;
		const workflow = parsed.data.workflow as WorkflowMcpCallContext;

		// 1. Identity. Deterministic in input order, content-guarded.
		const identified = await Promise.all(
			parsed.data.items.map(async (input, index) => {
				const subjectId = input.subjectId ?? input.productId ?? null;
				const digest = await sha256Hex(
					evidenceItemDigestInput({
						url: input.url,
						quote: input.quote,
						subjectId,
					}),
				);
				return { input, index, subjectId, digest };
			}),
		);

		const sealedByOrdinal = await readSealedEvidence(
			skillRuntimeDb(),
			runId,
			identified.map((entry) => evidenceItemId(entry.index)),
			this.env.SKILL_ARTIFACTS,
		);
		const collided = identified.filter((entry) => {
			const sealed = sealedByOrdinal.get(evidenceItemId(entry.index));
			return Boolean(sealed) && sealed?.digest !== entry.digest;
		});
		const sealedByDigest = await readSealedEvidence(
			skillRuntimeDb(),
			runId,
			collided.map((entry) => evidenceItemId(entry.index, entry.digest)),
			this.env.SKILL_ARTIFACTS,
		);

		const resolved = identified.map((entry) => {
			const ordinalId = evidenceItemId(entry.index);
			const ordinalSealed = sealedByOrdinal.get(ordinalId);
			if (ordinalSealed && ordinalSealed.digest === entry.digest) {
				return { ...entry, id: ordinalId, sealed: ordinalSealed };
			}
			if (ordinalSealed) {
				const collisionId = evidenceItemId(entry.index, entry.digest);
				const digestSealed = sealedByDigest.get(collisionId);
				return {
					...entry,
					id: collisionId,
					sealed:
						digestSealed && digestSealed.digest === entry.digest
							? digestSealed
							: null,
				};
			}
			return { ...entry, id: ordinalId, sealed: null };
		});

		// 2. Scrape + stage 1 for everything not already sealed.
		const pending = resolved.filter((entry) => !entry.sealed);
		const scraped = await mapWithConcurrency(
			pending,
			SCRAPE_CONCURRENCY,
			async (entry) => {
				try {
					const result = await callMcpTool(
						this.env,
						{ ...this.ctx.props.mcp, manifest: PLATFORM_EVIDENCE_MANIFEST },
						{
							namespace: EVIDENCE_SCRAPE_NAMESPACE,
							method: EVIDENCE_SCRAPE_METHOD,
							args: {
								url: entry.input.url,
								formats: ["markdown"],
								onlyMainContent: true,
							},
							workflow,
						},
					);
					const markdown = extractScrapedMarkdown(result);
					return {
						markdown,
						fetchedAt: new Date().toISOString(),
						// Digest the bytes we actually read — the evidence, not the request.
						sha256: markdown ? await sha256HexSafe(markdown) : null,
						error: null as string | null,
					};
				} catch (error) {
					logEvidenceFailure("evidence.scrape_failed", error, runId);
					return {
						markdown: "",
						fetchedAt: new Date().toISOString(),
						sha256: null,
						error: error instanceof Error ? error.message : String(error),
					};
				}
			},
		);

		// 3. Stage 2 — entailment for stage-1 misses only, each against only the
		//    passage its own source cites.
		const judgeQueue: EntailmentJudgeItem[] = [];
		const stage1 = pending.map((entry, index) => {
			const page = scraped[index];
			if (!page?.markdown) {
				return { entry, page, exact: false, judged: false };
			}
			const exact = exactQuoteMatch(page.markdown, entry.input.quote);
			if (exact) return { entry, page, exact: true, judged: false };
			judgeQueue.push({
				id: entry.id,
				claim: entry.input.claim ?? entry.input.quote,
				passage: selectCitedPassage(
					page.markdown,
					entry.input.quote,
					PASSAGE_WINDOW_CHARS,
				),
			});
			return { entry, page, exact: false, judged: true };
		});

		const judgeFailures: ReturnType<typeof contentFreeException>[] = [];
		const judge = createMcpJudge(
			this.env,
			{ ...this.ctx.props.mcp, manifest: PLATFORM_EVIDENCE_MANIFEST },
			runId,
			workflow,
			(error) => {
				if (judgeFailures.length < 5)
					judgeFailures.push(contentFreeException(error));
			},
		);
		const { verdicts, stats } = await runEntailmentJudge(judgeQueue, judge);
		if (judgeQueue.length > 0) {
			// A judge that resolved nothing is an outage, not a quiet degradation:
			// every paraphrase silently becomes "unsupported" and grounding collapses
			// to exact-match-only. Log it loudly enough to be alertable.
			const dead = stats.requested > 0 && stats.resolved === 0;
			logEvidenceJudgeSummary(
				dead ? "evidence.entailment_judge_dead" : "evidence.entailment",
				{
					runId,
					judge: JUDGE_LABEL,
					promptVersion: JUDGE_PROMPT_VERSION,
					stats,
					failures: judgeFailures,
				},
			);

			// A judge that claimed support and could not point at it is a trust
			// incident, not a statistic: it is the same tedi that wrote the claim,
			// asserting its own work is grounded. The check caught it — say so, so a
			// judge (or a prompt) that starts drifting is visible before it is normal.
			if (stats.spanRejected > 0) {
				logSkillRuntimeWarning("evidence.judge_span_rejected", {
					runId,
					judge: JUDGE_LABEL,
					promptVersion: JUDGE_PROMPT_VERSION,
					spanRejected: stats.spanRejected,
					resolved: stats.resolved,
				});
			}
		}

		// 4. Label, seal, return. A sealed record always wins over a fresh verdict.
		const items = await Promise.all(
			stage1.map(async (row) => {
				const { entry, page, exact, judged } = row;
				const verdict: ResolvedEntailment | undefined = judged
					? verdicts.get(entry.id)
					: undefined;
				const item = buildEvidenceItem({
					entry,
					page,
					exact,
					judged,
					verdict,
					judgeAvailable: Boolean(judge),
					model: JUDGE_LABEL,
				});
				const sealed = await this.seal(runId, item);
				return sealed;
			}),
		);

		const byId = new Map(items.map((item) => [item.id, item]));
		return resolved.map((entry) => {
			const fresh = byId.get(entry.id);
			// Sealed-first: a retry returns the verdict the run is already bound to.
			return entry.sealed ?? (fresh as EvidenceItem);
		});
	}

	/**
	 * Score the run's claims against the evidence.
	 *
	 * `evidence` in the payload is a convenience echo — only its ids are read.
	 * Every status comes from the sealed `evidence/<id>.json` record this bridge
	 * wrote, so a workflow cannot ground a claim by asserting that it is grounded.
	 * An id with no host-side record counts as no evidence at all.
	 */
	async score(payload: unknown): Promise<GroundingSummary> {
		return this.withStore(() =>
			scoreEvidence(this.env, this.ctx.props, payload),
		);
	}

	/**
	 * Calibrate the DEPLOYED judge on caller-supplied FIXED passages.
	 *
	 * This is the dogfooding counterpart of `eval/run-judge-eval.ts`: instead of
	 * re-creating the pipeline locally, a platform skill workflow feeds the gold
	 * set through the real production path — the same `createMcpJudge` (fresh
	 * blind sessions under `EVIDENCE_JUDGE_SESSION_PREFIX`, no cognitive addenda,
	 * no memory writes) driven by the same `runEntailmentJudge` ladder (batches
	 * ≤4 → retry → item fallback → span repair), with every span checked against
	 * the item's own passage. No scraping happens here, deliberately: the gold
	 * labels were assigned per passage, so a live page would invalidate them.
	 *
	 * Every judge exchange is sealed exactly as in `verify()` — the sealing
	 * lives inside `createMcpJudge` itself, so each call lands at
	 * `evidence/judge/{seq}-{hash}.json` with prompt hash, raw reply, and
	 * span-checked verdicts. That sealed trail is the only artifact calibration
	 * writes. It must never write `evidence/<id>.json` or
	 * `evidence/grounding.json`: calibration items are not run evidence, and a
	 * calibration passage must not be readable as grounding for the run's own
	 * claims.
	 *
	 * TRUST BOUNDARY: calibrate returns raw + resolved labels for SCORING the
	 * judge, but nothing it returns is usable by `score()` — `score()` re-reads
	 * only the sealed `evidence/<id>.json` records (see `readSealedEvidence`),
	 * which calibration never writes. Calibration therefore cannot mint
	 * grounding, no matter what ids or labels a workflow feeds it.
	 */
	async calibrate(payload: unknown): Promise<CalibrationSummary> {
		return this.withStore(() => this.calibrateInner(payload));
	}

	private async calibrateInner(payload: unknown): Promise<CalibrationSummary> {
		const parsed = CalibrateRequestSchema.safeParse(payload);
		if (!parsed.success) {
			throw new Error(
				`EVIDENCE_INVALID_REQUEST: ${JSON.stringify(parsed.error.issues)}`,
			);
		}
		const { runId } = this.ctx.props;
		const workflow = parsed.data.workflow as WorkflowMcpCallContext;

		const judgeFailures: ReturnType<typeof contentFreeException>[] = [];
		const judge = createMcpJudge(
			this.env,
			{ ...this.ctx.props.mcp, manifest: PLATFORM_EVIDENCE_MANIFEST },
			runId,
			workflow,
			(error) => {
				if (judgeFailures.length < 5)
					judgeFailures.push(contentFreeException(error));
			},
		);
		const items: EntailmentJudgeItem[] = parsed.data.items.map((item) => ({
			id: item.id,
			claim: item.claim,
			passage: item.passage,
		}));
		const { verdicts, stats } = await runEntailmentJudge(items, judge);

		// Same loudness contract as verify(): a judge that resolved nothing is an
		// outage, and a calibration pass is precisely the run that must notice.
		const dead = stats.requested > 0 && stats.resolved === 0;
		logEvidenceJudgeSummary(
			dead ? "evidence.calibration_judge_dead" : "evidence.calibrated",
			{
				runId,
				judge: JUDGE_LABEL,
				promptVersion: JUDGE_PROMPT_VERSION,
				stats,
				failures: judgeFailures,
			},
		);

		return {
			schemaVersion: EVIDENCE_SCHEMA_VERSION,
			items: buildCalibrationResults(items, verdicts),
			stats,
			promptVersion: JUDGE_PROMPT_VERSION,
			judge: JUDGE_LABEL,
		};
	}

	/** First writer wins — a replay can never rewrite a verdict already recorded. */
	private async seal(runId: string, item: EvidenceItem): Promise<EvidenceItem> {
		await recordArtifactOnceForRun(
			skillRuntimeDb(),
			runId,
			{
				path: evidenceArtifactPath(item.id),
				value: item,
				outcome: item.status === "unsupported" ? "failure" : "success",
			},
			this.env.SKILL_ARTIFACTS,
		);
		const readBack = await readSealedEvidence(
			skillRuntimeDb(),
			runId,
			[item.id],
			this.env.SKILL_ARTIFACTS,
		);
		return readBack.get(item.id) ?? item;
	}

	/**
	 * Read a cached research entry. Returns `{hit:false}` on a miss, an unreadable
	 * body, or an entry older than `maxAgeMs`. Best-effort: never throws on a
	 * storage wobble — a cache miss just means the discovery phase runs.
	 */
	async cacheGet(payload: unknown): Promise<ResearchCacheRead> {
		return this.withStore(() => this.cacheGetInner(payload));
	}

	private async cacheGetInner(payload: unknown): Promise<ResearchCacheRead> {
		const parsed = CacheGetRequestSchema.safeParse(payload);
		if (!parsed.success) {
			throw new Error(
				`EVIDENCE_INVALID_REQUEST: ${JSON.stringify(parsed.error.issues)}`,
			);
		}
		try {
			const obj = await this.env.SKILL_ARTIFACTS.get(
				researchCachePath(this.ctx.props.skillId, parsed.data.key),
			);
			const body = obj ? await obj.text() : null;
			return readResearchCache(body, {
				maxAgeMs: parsed.data.maxAgeMs,
				nowMs: Date.now(),
			});
		} catch {
			return { hit: false, value: null, ageMs: null };
		}
	}

	/**
	 * Write a research-cache entry. Best-effort — a failed write just means the
	 * next run re-gathers; caching is an optimization, never a correctness gate.
	 */
	async cachePut(payload: unknown): Promise<{ ok: boolean }> {
		return this.withStore(() => this.cachePutInner(payload));
	}

	private async cachePutInner(payload: unknown): Promise<{ ok: boolean }> {
		const parsed = CachePutRequestSchema.safeParse(payload);
		if (!parsed.success) {
			throw new Error(
				`EVIDENCE_INVALID_REQUEST: ${JSON.stringify(parsed.error.issues)}`,
			);
		}
		try {
			const body = writeResearchCache({
				skillId: this.ctx.props.skillId,
				key: parsed.data.key,
				value: parsed.data.value,
				nowMs: Date.now(),
			});
			await this.env.SKILL_ARTIFACTS.put(
				researchCachePath(this.ctx.props.skillId, parsed.data.key),
				body,
				{ httpMetadata: { contentType: "application/json" } },
			);
			return { ok: true };
		} catch {
			return { ok: false };
		}
	}
}
