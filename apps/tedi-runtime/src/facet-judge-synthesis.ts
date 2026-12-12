import { releaseOnExit } from "./rpc-lifetime";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	evaluationSystem,
	type EvaluationAdmission,
} from "./evaluation-context";
import {
	buildFacetTurnAnalyticsDataPoint,
	type FacetTurnAnalyticsDataPointEvent,
	hashAnalyticsLabel,
} from "@tedix/api-contract/schemas/mcp-analytics";
import { type TediSessionModelIdentity } from "@tedix/tedi-session/session-harness";
import { inferenceSource } from "./inference-guardrails";
import { JudgeSessionFacet } from "./judge-session-facet";
import { generationForSurface } from "./model-policy";
import {
	logTediRuntimeFailure,
	runtimeFailureType,
} from "./runtime-failure-log";
import { type FacetTurnUsage } from "./step-telemetry";
import { SynthesisSessionFacet } from "./synthesis-session-facet";
import type { RuntimeFacetTurnsHost } from "./runtime-facet-turns";

/**
 * Char cap for hydrating a pre-cutover judge conversation's parent-side
 * history into the facet's first turn. Judge
 * conversations are usually fresh; this only bounds the rare legacy carryover.
 */
const JUDGE_FACET_HYDRATION_CHAR_CAP = 4_000;

export const facetJudgeSynthesis = {
	/**
	 * Facet-per-conversation judge turn: run a blind
	 * verification (`evidence:judge:*`) turn on its OWN Pi facet instead of
	 * the parent's multi-session loop. One facet per judge conversation (name =
	 * sanitized session key), spawned lazily and reused across turns — the
	 * facet's isolated, initially-empty SQLite makes blindness STRUCTURAL
	 * (nothing to bleed) where the parent path relied on vigilance gates.
	 *
	 * The parent keeps everything canonical: the session-harness user/assistant
	 * appends, run events, and the deterministic runId contract all happen in
	 * durable chat settlement — this helper only produces the assistant
	 * text. Persona + per-role model are stamped per turn (`configure`), so
	 * model-policy changes apply to the very next verdict.
	 *
	 * Pre-cutover continuity: a judge conversation whose earlier turns ran on
	 * the parent path has history only in the parent harness; on the facet's
	 * FIRST turn that history is hydrated in as an explicit context block.
	 * Fail-soft: hydration errors degrade to an empty history (judge sessions
	 * are usually fresh), and any facet error surfaces as a normal turn error
	 * through the shared post-turn ledger path — never a dropped turn.
	 */
	/**
	 * Queryable facet-turn observability: the co-located console
	 * lines are the human trail but Workers Logs samples them away under load,
	 * so latency/error graduation decisions
	 * read from Analytics Engine instead. Fail-soft: an AE write must never
	 * throw into a turn.
	 */
	emitFacetTurnDatapoint(
		this: RuntimeFacetTurnsHost,
		event: FacetTurnAnalyticsDataPointEvent,
	): void {
		try {
			this.env.RUNTIME_ANALYTICS?.writeDataPoint(
				buildFacetTurnAnalyticsDataPoint({
					tediId: this.state.tediId ?? "",
					...event,
				}),
			);
		} catch {
			/* AE write is best-effort */
		}
	},
	async runJudgeFacetTurn(
		this: RuntimeFacetTurnsHost,
		input: {
			runId: string;
			sessionKey: string;
			guardedUserText: string;
			userTs: number;
			actingUserId?: string;
		},
	): Promise<{
		assistantText: string;
		turnError: string | null;
		modelIdentity?: TediSessionModelIdentity;
	}> {
		const runId = input.runId;
		await this.acceptRuntimeTurn(runId, input.sessionKey, input, true);
		const facetName = input.sessionKey.replace(/[^a-zA-Z0-9_-]/g, "_");
		const t0 = Date.now();
		let firstFacetTurn = false;
		try {
			const facet = await this.subAgent(JudgeSessionFacet, facetName);
			using _facet = releaseOnExit(facet);
			const source = inferenceSource(input.sessionKey, "judge");
			const { priorTurnCount } = await facet.configureJudgeTurn({
				runId,
				sessionKey: input.sessionKey,
				aigMetadata: this.tediAigMetadata(source, {
					runId,
					sessionKey: input.sessionKey,
					...(input.actingUserId ? { actingUserId: input.actingUserId } : {}),
				}),
				system: this.state.systemPrompt,
			});
			firstFacetTurn = priorTurnCount === 0;
			let text = input.guardedUserText;
			if (priorTurnCount === 0) {
				try {
					const prior = await this.sessionHarness.buildContext(
						input.sessionKey,
						{ excludeUserTs: input.userTs, requireContent: true },
					);
					if (prior.length > 0) {
						const rendered = prior
							.map((message) =>
								typeof message.content === "string"
									? `${message.role}: ${message.content}`
									: "",
							)
							.filter(Boolean)
							.join("\n")
							.slice(-JUDGE_FACET_HYDRATION_CHAR_CAP);
						text = `Prior turns in this verification conversation (context only):\n${rendered}\n\n---\n\n${text}`;
					}
				} catch {
					// Fail-soft: hydration is best-effort; judges are usually fresh.
				}
			}
			const result = await facet.runJudgeTurn({ text });
			using _result = releaseOnExit(result);
			console.log("[judge-facet] turn complete", {
				facetName,
				modelIdentity: result.modelIdentity,
				requestId: result.requestId,
				sessionKey: input.sessionKey,
				totalMs: Date.now() - t0,
				turnCount: result.turnCount,
				turnMs: result.turnMs,
			});
			this.emitFacetTurnDatapoint({
				surface: "judge",
				outcome: "complete",
				facetNameHash: hashAnalyticsLabel(facetName),
				turnMs: result.turnMs,
				totalMs: Date.now() - t0,
				firstFacetTurn,
				turnCount: result.turnCount,
			});
			return {
				assistantText: result.assistantText,
				turnError: null,
				modelIdentity: result.modelIdentity,
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logTediRuntimeFailure("tedi.facet.judge_turn_failed", error, "error");
			this.emitFacetTurnDatapoint({
				surface: "judge",
				outcome: "error",
				errorClass: runtimeFailureType(error),
				facetNameHash: hashAnalyticsLabel(facetName),
				totalMs: Date.now() - t0,
				firstFacetTurn,
			});
			return { assistantText: "", turnError: message };
		}
	},
	async runSynthesisFacetTurn(
		this: RuntimeFacetTurnsHost,
		input: {
			evaluation?: EvaluationAdmission;
			sessionKey: string;
			guardedUserText: string;
			runId: string;
			actingUserId?: string;
		},
	): Promise<{
		assistantText: string;
		turnError: string | null;
		usage?: FacetTurnUsage;
		modelIdentity?: TediSessionModelIdentity;
	}> {
		await this.acceptRuntimeTurn(input.runId, input.sessionKey, input, true);
		// One facet per run keeps synthesis self-contained even if a producer
		// accidentally reuses its session key. No harness-history hydration occurs.
		const facetName = input.evaluation
			? `eval_${await sha256Hex(input.runId)}`
			: `synth_${hashAnalyticsLabel(`${input.sessionKey}:${input.runId}`)}`;
		const system = input.evaluation
			? evaluationSystem(input.evaluation)
			: `${this.state.systemPrompt}\n\n` +
				"Tool-free workflow synthesis: use only the supplied message. " +
				"Do not request tools, memory, or missing context. Return the requested " +
				"bounded synthesis directly.";
		const t0 = Date.now();
		try {
			const facet = await this.subAgent(SynthesisSessionFacet, facetName);
			using _facet = releaseOnExit(facet);
			const source = inferenceSource(input.sessionKey, "mcp");
			await facet.configureSynthesisTurn({
				evaluation: input.evaluation,
				...(input.evaluation
					? {
							generation: generationForSurface(
								this.runtimeConfigCache.modelPolicy,
								"chat",
							),
						}
					: {}),
				runId: input.runId,
				sessionKey: input.sessionKey,
				aigMetadata: this.tediAigMetadata(source, {
					runId: input.runId,
					sessionKey: input.sessionKey,
					...(input.actingUserId ? { actingUserId: input.actingUserId } : {}),
				}),
				modelRef:
					this.modelOverrideForSurface(input.evaluation ? "chat" : "synthesis")
						?.modelRef ?? null,
				system,
			});
			const result = await facet.runSynthesisTurn({
				text: input.guardedUserText,
			});
			using _result = releaseOnExit(result);
			console.log("[synthesis-facet] turn complete", {
				facetName,
				modelIdentity: result.modelIdentity,
				requestId: result.requestId,
				sessionKey: input.sessionKey,
				totalMs: Date.now() - t0,
				turnCount: result.turnCount,
				turnMs: result.turnMs,
			});
			this.emitFacetTurnDatapoint({
				surface: "mcp",
				outcome: "complete",
				facetNameHash: hashAnalyticsLabel(facetName),
				turnMs: result.turnMs,
				totalMs: Date.now() - t0,
				firstFacetTurn: result.turnCount === 1,
				turnCount: result.turnCount,
			});
			return {
				assistantText: result.assistantText,
				turnError: null,
				...(result.usage ? { usage: result.usage } : {}),
				modelIdentity: result.modelIdentity,
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logTediRuntimeFailure("tedi.facet.synthesis_turn_failed", error, "error");
			this.emitFacetTurnDatapoint({
				surface: "mcp",
				outcome: "error",
				errorClass: runtimeFailureType(error),
				facetNameHash: hashAnalyticsLabel(facetName),
				totalMs: Date.now() - t0,
				firstFacetTurn: true,
			});
			return { assistantText: "", turnError: message };
		}
	},
};
