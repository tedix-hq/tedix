import type { TraceBundleOutcome } from "@tedix/api-contract/schemas/harness-trace-bundle";
import {
	buildHarnessComponents,
	gradeTurn,
	harnessVersionCacheEntry,
	LIVE_TURN_EVAL_LANE,
	LIVE_TURN_TASK_SET_ID,
	liveTurnEvalIds,
	matchingHarnessVersionId,
	parseLoopPolicyComponent,
} from "@tedix/context-core/harness-version";
import {
	DEFAULT_TRACE_SAFETY_POLICY,
	traceSafetyPolicyId,
} from "@tedix/context-core/trace-safety";
import { errorMessage } from "@tedix/worker-kit/error-message";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import type { HttpPlatformClient } from "./brain/platform-client";
import { organizationStorageWrite } from "./organization-storage-write";
import {
	formatFailureTraceBundle,
	formatSuccessTraceBundle,
} from "./runtime-trace-bundle-format";
import type { RuntimeTraceHost } from "./runtime-trace-host";
import {
	type TraceMemoryHit,
	type TraceRecoveryEvidence,
	type TraceSkillHit,
	writeTraceBundle,
} from "./trace-bundle-writer";

export const runtimeTrace = {
	/**
	 * Memory-hit evidence (→ memory-hits.jsonl) for the trace bundle, derived from
	 * the prompt-injected brain digest already in hand — the SAME retrieval the
	 * model saw this turn (no second memory query). One row per indexed domain
	 * (the in-prompt knowledge surface) plus one row per budget-DROPPED fact id so
	 * the channel is honest about what the digest omitted. Summaries are truncated
	 * to 200 chars, matching the bridge's own `memoryLearn` summary cap; the shared
	 * FAIL-CLOSED redactor scrubs every row before it is written. Returns `[]` when
	 * no digest is loaded so the bundle writer omits the file (back-compatible).
	 */

	async buildMemoryHitsForBundle(
		this: RuntimeTraceHost,
	): Promise<TraceMemoryHit[]> {
		try {
			await this.ensureBrainDigestLoaded();
			const digest = this.brainDigest;
			if (!digest) return [];
			const hits: TraceMemoryHit[] = [];
			const domainNames = digest.domainNames ?? [];
			for (const domain of domainNames) {
				const name = (domain ?? "").trim();
				if (!name) continue;
				hits.push({
					summary: name.slice(0, 200),
					domain: name,
					source: "brain-digest",
				});
			}
			for (const factId of digest.droppedFactIds ?? []) {
				const id = (factId ?? "").trim();
				if (!id) continue;
				hits.push({ factId: id, dropped: true, source: "brain-digest" });
			}
			return hits.slice(0, 50);
		} catch (err) {
			console.warn("[isolate.trace] memory-hit assembly failed:", {
				error: errorMessage(err),
			});
			return [];
		}
	},

	/**
	 * Skill/guidance evidence (→ skills.jsonl) for the trace bundle, derived from
	 * the MCP runtime's `listGuidanceResources()` — the SAME `- skill {name}:
	 * {summary}` block disclosed to the model in the per-turn system prompt. Each
	 * summary is truncated to 200 chars; the shared FAIL-CLOSED redactor scrubs
	 * every row before it is written. Returns `[]` when no guidance is present so
	 * the bundle writer omits the file (back-compatible).
	 */

	async buildSkillHitsForBundle(
		this: RuntimeTraceHost,
	): Promise<TraceSkillHit[]> {
		try {
			const mcpRuntime = await this.getMcpRuntime();
			if (!mcpRuntime) return [];
			const guidance = mcpRuntime.listGuidanceResources();
			const hits: TraceSkillHit[] = [];
			for (const g of guidance) {
				const summary = (g.summary ?? "").trim();
				if (!summary) continue;
				hits.push({
					kind: g.kind,
					name: g.name,
					summary: summary.slice(0, 200),
					uri: g.uri,
					serverName: g.serverName,
				});
			}
			return hits.slice(0, 50);
		} catch (err) {
			console.warn("[isolate.trace] skill-hit assembly failed:", {
				error: errorMessage(err),
			});
			return [];
		}
	},

	/**
	 * Ensure an `active` HarnessVersion exists for this tedi and return its id.
	 *
	 * Builds the live component-hash set (system prompt + model + active
	 * directive provenance + MCP routing + runtime kind) and asks the API to
	 * ensure-active. The API decides bump-vs-no-op by diffing against the
	 * current active version. We cache the resulting id + components in DO state
	 * so a warm DO skips the RPC entirely while the component set is unchanged.
	 *
	 * Returns the active version id, or `null` if it could not be resolved
	 * (caller emits the bundle without a version stamp rather than dropping it).
	 */

	async ensureActiveHarnessVersion(
		this: RuntimeTraceHost,
		platform: HttpPlatformClient,
		tediId: string,
		orgId: string | undefined,
	): Promise<string | null> {
		try {
			const directiveProvenanceHashes = this.compiledDirectives
				.map((d) => d.provenanceHash)
				.filter((h): h is string => typeof h === "string" && h.length > 0);
			const components = await buildHarnessComponents({
				systemPrompt: this.state.systemPrompt,
				model: this.env.AZURE_CHAT_DEPLOYMENT,
				directiveProvenanceHashes,
				mcpAppSlug: this.state.slug || undefined,
				runtimeKind: "agent",
				// Stamp the EFFECTIVE governed loop policy. This both records the live
				// entitlement and makes a legacy 10-step active version bump after its
				// plan/per-tedi governance is loaded.
				loopPolicy: this.auditLoopPolicy(),
			});

			const cachedVersionId = matchingHarnessVersionId(
				this.state.harnessVersionId && this.state.harnessComponents
					? harnessVersionCacheEntry(
							this.state.harnessVersionId,
							this.state.harnessComponents,
						)
					: null,
				components,
			);
			if (cachedVersionId) return cachedVersionId;

			const result = await platform.ensureActiveHarnessVersion({
				components,
				runtimeKind: "agent",
				orgId,
				// Stamp the trace-safety policy id onto the version row so the
				// redaction policy that governed a run's raw evidence is auditable
				// from the version itself, not only the bundle manifest / R2
				// customMetadata. Same id the trace-bundle writer records.
				traceSafetyPolicyId: traceSafetyPolicyId(DEFAULT_TRACE_SAFETY_POLICY),
			});
			this.setState({
				...this.state,
				harnessVersionId: result.version.id,
				harnessComponents: components,
				// Read back the auditable policy descriptor. D1 governance remains
				// authoritative for the ceiling when effectiveStepCeiling runs next turn;
				// fail soft to the current effective policy if absent/unparseable.
				harnessLoopPolicy:
					parseLoopPolicyComponent(result.version.components.loop_policy) ??
					this.auditLoopPolicy(),
			});
			if (result.bumped) {
				console.log(
					`[isolate.harness] version bumped to ${result.version.version} (${result.version.id}) tedi=${tediId}`,
				);
			}
			return result.version.id;
		} catch (err) {
			console.warn("[isolate.harness] ensureActiveHarnessVersion failed", {
				exception: exceptionTopology(err),
			});
			// Fall back to any cached id so the bundle still gets a stamp.
			return this.state.harnessVersionId ?? null;
		}
	},

	/**
	 * Emit ONE TraceBundle per run. References (does not duplicate) the run's
	 * ledger event ids — derived deterministically from the `{runId}:{seq}`
	 * scheme `mirrorTurnToLedger` writes — stamps the active `harnessVersionId`,
	 * and references the run's rationale records + artifacts collected during the
	 * bridge fan-out ({@link State.pendingTraceIds}, keyed by the same
	 * deterministic runId).
	 *
	 * Idempotent on the deterministic bundle id `${runId}:bundle`. This emits
	 * from BOTH the ledger-mirror step (which has the event ids) and the
	 * bridge step (which has the rationale/artifact ids) — `recordTraceBundle`
	 * MERGES the id arrays on conflict, so whichever step lands second completes
	 * the bundle rather than being dropped. The rationale/artifact arrays read
	 * here are best-effort: if the bridge step has not finished when the mirror
	 * emits, they are empty and the bridge's own emission fills them in.
	 * Best-effort + fail-soft.
	 */

	async emitTraceBundleForRun(
		this: RuntimeTraceHost,
		opts: {
			platform: HttpPlatformClient;
			tediId: string;
			orgId: string | undefined;
			conversationId: string;
			sessionKey?: string;
			/** Pre-built STABLE runId — same id the ledger 4-event chain keys on. */
			runId: string;
			startedAt?: string;
			endedAt?: string;
			emitConversationCreated: boolean;
			/**
			 * Raw-evidence inputs (bridge path only). When present, the redacted
			 * `harness/runs/<runId>/...` folder is written to R2 and `bundleUri` is set.
			 * Absent on the ledger-mirror path (ids only); `recordTraceBundle` coalesces
			 * the non-null `bundleUri` so whichever path supplies evidence wins.
			 */
			evidence?: { userText: string; assistantText: string };
			/**
			 * Live-turn score id for THIS run (Slice B). When supplied (the bridge path
			 * scores the turn first), it is stamped onto the bundle so
			 * `trace_bundles.evalResultId` links the bundle to the score it earned.
			 * `recordTraceBundle` coalesces the non-null id so whichever path supplies
			 * it wins; the ledger-mirror path leaves it unset.
			 */
			evalResultId?: string;
			throwOnFailure?: boolean;
		},
	): Promise<void> {
		try {
			const runId = opts.runId;
			const createdAt = new Date().toISOString();
			const startedAt = opts.startedAt ?? createdAt;
			const endedAt = opts.endedAt ?? createdAt;
			const harnessVersionId = await this.ensureActiveHarnessVersion(
				opts.platform,
				opts.tediId,
				opts.orgId,
			);
			if (!harnessVersionId) {
				if (opts.throwOnFailure)
					throw new Error("Learning trace harness version is unavailable");
				console.warn(
					"[isolate.harness] no harness version; skipping trace bundle",
				);
				return;
			}
			const { rationaleRecordIds, artifactIds } =
				this.getPendingTraceIds(runId);

			// Retain the steps until the row is recorded so a delivery retry can reuse them.
			const usageSteps = this.peekPendingToolSteps(runId);

			// Raw-evidence layer (FAIL-CLOSED redaction inside writeTraceBundle):
			// only the bridge path supplies evidence; the ledger path leaves
			// bundleUri unset. Never blocks the bundle row on an R2 hiccup.
			let bundleUri: string | undefined;
			if (opts.evidence) {
				// Learning-substrate evidence already in hand at bridge time: the
				// prompt-injected brain digest (memory-hits.jsonl) and the per-turn
				// MCP guidance block (skills.jsonl). Both fail-soft to [] and are
				// omitted from the bundle when empty (back-compatible).
				const [memoryHits, skills] = await Promise.all([
					this.buildMemoryHitsForBundle(),
					this.buildSkillHitsForBundle(),
				]);
				const uri = await writeTraceBundle({
					withWrite: (write) => {
						if (!opts.orgId)
							throw new Error("Organization identity is not resolved");
						return organizationStorageWrite(this.env, opts.orgId, "r2", write);
					},
					bucket: this.env.TEDI_STORAGE,
					bucketName: this.env.TEDI_STORAGE_BUCKET_NAME,
					evidence: {
						tediId: opts.tediId,
						orgId: opts.orgId,
						conversationId: opts.conversationId,
						runId,
						harnessVersionId,
						runtimeKind: "agent",
						systemPrompt: this.state.systemPrompt,
						userText: opts.evidence.userText,
						assistantText: opts.evidence.assistantText,
						memoryHits,
						skills,
						toolSteps: usageSteps,
						outcome: "success",
						createdAt,
					},
					knownSecrets: [],
				});
				bundleUri = uri ?? undefined;
			}

			await opts.platform.recordTraceBundle(
				formatSuccessTraceBundle({
					tediId: opts.tediId,
					orgId: opts.orgId,
					conversationId: opts.conversationId,
					sessionKey: opts.sessionKey,
					runId,
					harnessVersionId,
					startedAt,
					endedAt,
					emitConversationCreated: opts.emitConversationCreated,
					rationaleRecordIds,
					artifactIds,
					evalResultId: opts.evalResultId,
					assistantText: opts.evidence?.assistantText,
					toolSteps: usageSteps,
					bundleUri,
					createdAt,
				}),
			);
			if (opts.evidence) this.takePendingToolSteps(runId);
			if (opts.throwOnFailure)
				console.log({ event: "tedi.learning.trace_bundle.persisted", runId });
		} catch (err) {
			console.warn("[isolate.harness] emitTraceBundleForRun failed", {
				exception: exceptionTopology(err),
			});
			if (opts.throwOnFailure)
				throw new Error("Learning trace bundle persistence failed");
			// Fail-soft — never break the ledger mirror or chat.
		}
	},

	/**
	 * Score the just-closed turn into a HarnessEvalResult against the tedi's
	 * ACTIVE harness version, so that version accumulates a real `meanScore` from
	 * production episodes (Slice B of closing the harness learning loop). NOT a
	 * synthetic CI run — this is the running isolate grading its own turns.
	 *
	 * Deterministic grading (NO model): {@link gradeTurn} reduces the run outcome
	 * + assistant answer + tool-result count into a [0,1] score + a gate map +
	 * a `passed` boolean, mirroring the substring/threshold rubric of
	 * `scripts/harness/eval-tasks.ts`. Writes ONE result + a 1-row run on the
	 * `validation` lane / `live-turn-v1` task set via the platform RPCs, then
	 * returns the deterministic `evalResultId` so the SAME run's trace bundle can
	 * link to it (`trace_bundles.evalResultId`).
	 *
	 * STRICT fail-soft: every path is wrapped in try/catch that logs + swallows.
	 * It runs in the queued, off-hot-path bridge step AFTER the reply is sent, so
	 * a scoring throw/timeout can never fail or delay a chat turn. It also NEVER
	 * writes `promotion_status` — the candidate MARK is done server-side on the
	 * version's metadata; the live `active` pointer is untouched here.
	 *
	 * Returns the `evalResultId` on success, or `null` when scoring was skipped or
	 * failed (the caller then emits the bundle without an eval link).
	 */

	async scoreTurn(
		this: RuntimeTraceHost,
		opts: {
			platform: HttpPlatformClient;
			tediId: string;
			orgId: string | undefined;
			runId: string;
			assistantText: string;
			outcome: TraceBundleOutcome;
			unrecoveredError?: boolean;
		},
	): Promise<string | null> {
		try {
			const orgId = opts.orgId;
			if (!orgId) return null;
			const harnessVersionId = await this.ensureActiveHarnessVersion(
				opts.platform,
				opts.tediId,
				opts.orgId,
			);
			if (!harnessVersionId) {
				console.warn(
					"[isolate.harness] no harness version; skipping turn score",
				);
				return null;
			}

			const { score, gates, passed } = gradeTurn({
				outcome: opts.outcome,
				assistantText: opts.assistantText,
				toolResultCount: this.peekToolResultCount(opts.runId),
				unrecoveredError: opts.unrecoveredError,
			});

			const ids = liveTurnEvalIds(harnessVersionId, opts.runId);
			const createdAt = new Date().toISOString();

			// ONE leaf result + a 1-row run rolled up on the validation lane. Both
			// writes are conflict-do-nothing on their deterministic ids, so a queue
			// retry of this step re-emits the same rows without double-counting.
			await opts.platform.recordEvalResult({
				id: ids.resultId,
				harnessVersionId,
				tediId: opts.tediId,
				orgId: orgId,
				score,
				gates,
				passed,
				lane: LIVE_TURN_EVAL_LANE,
				taskSetId: LIVE_TURN_TASK_SET_ID,
				createdAt,
				metadata: {
					runId: opts.runId,
					outcome: opts.outcome,
					source: "live-turn",
				},
			});
			await opts.platform.recordEvalRun({
				id: ids.runId,
				harnessVersionId,
				tediId: opts.tediId,
				orgId: orgId,
				lane: LIVE_TURN_EVAL_LANE,
				taskSetId: LIVE_TURN_TASK_SET_ID,
				total: 1,
				passed: passed ? 1 : 0,
				failed: passed ? 0 : 1,
				meanScore: score,
				eligible: passed,
				createdAt,
				metadata: { runId: opts.runId, source: "live-turn" },
			});

			return ids.resultId;
		} catch (err) {
			console.warn("[isolate.harness] scoreTurn failed", {
				exception: exceptionTopology(err),
			});
			// STRICT fail-soft — scoring must never break or delay a chat turn.
			return null;
		}
	},

	/** Write failure evidence before the canonical run.failed mirror. Partial content stays out of the bundle. */

	async emitFailureTraceBundle(
		this: RuntimeTraceHost,
		opts: {
			runId: string;
			conversationId: string;
			sessionKey: string;
			startedAt: string;
			userText: string;
			partialTextLength: number;
			reason: string;
			recovery?: TraceRecoveryEvidence;
		},
	): Promise<string | undefined> {
		try {
			await this.ensureIdentity();
			const { tediId, orgId } = this.state;
			if (!tediId) return undefined;
			const platform = await this.getPlatformClient();
			if (!platform) return undefined;
			const createdAt = new Date().toISOString();

			const harnessVersionId = await this.ensureActiveHarnessVersion(
				platform,
				tediId,
				orgId || undefined,
			);
			if (!harnessVersionId) {
				console.warn(
					"[isolate.harness] no harness version; skipping recovery trace bundle",
				);
				return undefined;
			}

			const bundleUri =
				(await writeTraceBundle({
					withWrite: (write) => {
						if (!orgId)
							throw new Error("Organization identity is not resolved");
						return organizationStorageWrite(this.env, orgId, "r2", write);
					},
					bucket: this.env.TEDI_STORAGE,
					bucketName: this.env.TEDI_STORAGE_BUCKET_NAME,
					evidence: {
						tediId,
						orgId: orgId || undefined,
						conversationId: opts.conversationId,
						runId: opts.runId,
						harnessVersionId,
						runtimeKind: "agent",
						systemPrompt: this.state.systemPrompt,
						userText: opts.userText,
						// No completed assistant output on the recovery path.
						assistantText: "",
						recovery: opts.recovery,
						outcome: "failure",
						createdAt,
					},
					knownSecrets: [],
				})) ?? undefined;

			await platform.recordTraceBundle(
				formatFailureTraceBundle({
					tediId,
					orgId: orgId || undefined,
					conversationId: opts.conversationId,
					sessionKey: opts.sessionKey,
					runId: opts.runId,
					harnessVersionId,
					startedAt: opts.startedAt,
					reason: opts.reason,
					partialTextLength: opts.partialTextLength,
					recovery: opts.recovery,
					bundleUri,
					createdAt,
				}),
			);

			return bundleUri;
		} catch (err) {
			console.warn("[isolate.harness] emitFailureTraceBundle failed", {
				exception: exceptionTopology(err),
			});
			// Fail-soft — never break the recovery ledger mirror or chat.
			return undefined;
		}
	},
};
