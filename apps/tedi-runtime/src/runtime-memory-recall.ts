import { measurePromptComposition } from "@tedix/context-core/prompt-composition";
import { serializeRetrievedSkills } from "@tedix/context-core/skill-retrieval-serialization";
import type {
	RetrievedSkillMatch,
	RetrievableSkill,
} from "@tedix/context-core/skill-retrieval-types";
import { DEFAULT_SESSION_KEY } from "@tedix/tedi-session/session-harness";
import { serializeBrainDigest } from "./brain/brain-digest";
import type { SkillSearchEntry } from "./brain/platform-client-skills";
import { memoryRecallQuery } from "./cognitive-addenda";
import { logTediSourceFailure } from "./context-failure-log";
import type { ActiveTurnBinding } from "./runtime-state";
import { selectSkillsWithJev } from "./jev-skill-ranking";
import {
	DELEGATED_MEMORY_RECALL_BUDGET_MS,
	DELEGATED_MEMORY_RECALL_LIMIT,
	isTrivialRecallQuery,
	type MemoryRecallReport,
	recallLongTermMemoryBlock,
} from "./memory-recall";
import {
	selectGuidanceSkills,
	SkillGuidanceTurnGate,
} from "./skill-guidance-store-do";
import { parseSkillRetrievalKnobs } from "./skill-retrieval-corpus-store-do";
import { refreshTurnMemory } from "./turn-memory";
import { memorySourceReferences } from "@tedix/context-core/memory-freshness";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import {
	relevantContextLines,
	WORKSPACE_GUEST_CONTEXT_CHARS,
} from "./workspace-guest-context";
import type { RecallHistory, RuntimeMemoryHost } from "./runtime-memory";

export {
	cacheRetrievalCorpus,
	ensureBrainDigestLoaded,
	ensureRetrievalCorpusLoaded,
	ensureSkillGuidanceLoaded,
	getRetrievalCorpusStore,
	getSkillGuidanceStore,
} from "./runtime-memory-recall-stores";

/**
 * Act-time skill-retrieval injection stamp (`recordSkillRetrieval`): which
 * proven skills were matched into this turn's prompt. Deliberately a
 * `context.injected` event, NOT a `skill_usage_events` row — retrieval is not
 * execution, and the execute-to-promote ledger must stay untouched. The
 * retrieved→used rate joins these events with `skill_usage_events` on skillId
 * within the run/conversation window.
 */
type SkillRetrievalTelemetryPayload = {
	source: "skill-retrieval";
	phase: "pre-turn-injection";
	matched: number;
	skills: Array<{
		skillId: string;
		slug: string | null;
		lifecycleState: string | null;
		overlap: number;
	}>;
};

/**
 * Compact skill guidance block for progressive disclosure. Returns a
 * one-line-per-skill summary list to inject into the system prompt so the
 * model knows which of the tedi's own platform skills are available before
 * deciding to call `read_skill` for the full procedure.
 *
 * Served from the DO SQLite cache and refreshed PER TURN by
 * {@link SkillGuidanceTurnGate} — the cached block goes into this turn and
 * the rebuild runs behind it, so a skill the tedi recorded is visible on its
 * next turn rather than after the 4-hour warmer. Returns "" when no skills
 * exist, so young tedis are unaffected.
 */
export async function skillGuidanceAddendum(
	this: RuntimeMemoryHost,
): Promise<string> {
	this.ensureSkillGuidanceLoaded();
	if (!this.skillGuidanceGate) {
		this.skillGuidanceGate = new SkillGuidanceTurnGate({
			build: () => this.buildAndCacheSkillGuidance(),
			background: (task) => this.ctx.waitUntil(task),
		});
	}
	return await this.skillGuidanceGate.textForTurn(this.skillGuidanceText ?? "");
}

/**
 * Act-time retrieved-skills addendum — the AWM/Memp "retrieve" leg. Matches
 * the turn's user text against the cached org-readable corpus (proven/
 * crystallized/active skills only, org-scoped mined workflows included) and
 * injects the top-K relevant procedures as a compact token-capped block.
 *
 * Baseline selection is deterministic and local: keyword/
 * tag/tool-sequence overlap with a relevance floor, then lifecycle priority
 * (crystallized > proven > active — never drafts), then recency-weighted
 * success rate from the usage-ledger rollups. Tenant-opted Jev may rerank
 * eligible candidates through the API; unavailable judgments retain the baseline.
 * The corpus refreshes with skill guidance every 4 hours. Knobs ride Worker vars
 * (`TEDI_SKILL_RETRIEVAL_TOP_K`, `TEDI_SKILL_RETRIEVAL_MIN_OVERLAP`);
 * `TOP_K=0` disables. Returns "" when nothing clears the floor, so the
 * prompt is unchanged (the common case for off-topic turns).
 *
 * Telemetry: matched injections are stamped as a `context.injected` runtime
 * event with `source: "skill-retrieval"` ({@link recordSkillRetrieval}) —
 * NOT as a skill-usage event (retrieval is not execution; the
 * `SkillUsageSource` enum and the execute-to-promote ledger stay untouched).
 * Later reporting requires an exact same-turn tool completion naming the
 * skill workflow run, its pinned origin turn and skill, and a terminal usage
 * event. A nearby skill use alone never proves this retrieval was used.
 */
export async function retrievedSkillsAddendum(
	this: RuntimeMemoryHost,
	userText: string,
	telemetryBinding?: ActiveTurnBinding | null,
	corpusOverride?: RetrievableSkill[] | null,
	workspaceGuest = false,
): Promise<string> {
	const knobs = parseSkillRetrievalKnobs(
		this.env as unknown as {
			TEDI_SKILL_RETRIEVAL_TOP_K?: string;
			TEDI_SKILL_RETRIEVAL_MIN_OVERLAP?: string;
		},
	);
	if (knobs.topK <= 0 || (workspaceGuest && isTrivialRecallQuery(userText)))
		return "";
	this.ensureRetrievalCorpusLoaded();
	if (
		corpusOverride === undefined &&
		this.retrievalCorpus === null &&
		!this.retrievalCorpusWarmAttempted
	) {
		// Cold cache on an already-deployed tedi whose guidance row predates
		// the corpus: one warm attempt per DO instance via the shared skills
		// fetch (idempotent for guidance thanks to its fingerprint gate).
		this.retrievalCorpusWarmAttempted = true;
		await this.buildAndCacheSkillGuidance();
	}
	const corpus =
		corpusOverride === undefined ? this.retrievalCorpus : corpusOverride;
	if (!corpus || corpus.length === 0) return "";
	const ctx = await this.resolveTurnTelemetry({
		binding: telemetryBinding ?? this.activeTurnBinding,
	});
	const matches = await selectSkillsWithJev({
		skills: corpus,
		query: userText,
		options: { topK: knobs.topK, minOverlap: knobs.minOverlap },
		runId: ctx?.runId,
		refusalKey: ctx?.tediId,
		rank: ctx
			? (input, signal) => ctx.platform.rankSkills(input, signal)
			: undefined,
		onExecutionAttempts: async (receipt) => {
			const first = receipt.executionAttempts[0];
			if (!ctx || !first) return;
			await this.eventOutbox.publish({
				id: `${ctx.runId}:jev-skill-ranking:${first.executionId}`,
				tediId: ctx.tediId,
				kind: "context.injected",
				conversationId: ctx.conversationId,
				runId: ctx.runId,
				payload: { source: "jev-skill-ranking", ...receipt },
				runtime: { backend: "cloudflare-agents" },
				createdAt: new Date().toISOString(),
			});
		},
	});
	if (matches.length === 0) return "";
	void this.recordSkillRetrieval(
		matches,
		telemetryBinding ?? this.activeTurnBinding,
	).catch(() => {
		/* fail-soft — never break a turn on a telemetry write */
	});
	if (workspaceGuest) {
		const intro =
			"Matched skills. Read the applicable procedure with env.tedi.call({ tool: 'read_skill', args: { slug } }) before following it.";
		const lines = matches.map(({ skill }) => {
			const slug = skill.slug ?? skill.id;
			return "- " + slug + ": " + skill.title;
		});
		return [
			intro,
			wrapUntrustedInput(
				lines
					.filter((line) => line.length <= 250)
					.slice(
						0,
						Math.floor(
							(WORKSPACE_GUEST_CONTEXT_CHARS.skills - intro.length - 100) / 251,
						),
					)
					.join("\n"),
				"matched_skills",
			),
		].join("\n");
	}
	return serializeRetrievedSkills(matches);
}

/**
 * Stamp which skills were act-time-retrieved into this turn's prompt as a
 * `context.injected` runtime event (mirrors {@link recordDirectiveUsage}).
 * This is the retrieval half of the retrieved→used metric. Execution is
 * established separately by exact workflow-run and terminal-usage evidence.
 */
export async function recordSkillRetrieval(
	this: RuntimeMemoryHost,
	matches: RetrievedSkillMatch[],
	binding?: ActiveTurnBinding | null,
): Promise<void> {
	const ctx = await this.resolveTurnTelemetry({ binding });
	if (!ctx) return;
	const { tediId, runId, conversationId, platform } = ctx;
	const sequence = this.skillRetrievalEventSequence++;
	const payload: SkillRetrievalTelemetryPayload = {
		source: "skill-retrieval",
		phase: "pre-turn-injection",
		matched: matches.length,
		skills: matches.map((m) => ({
			skillId: m.skill.id,
			slug: m.skill.slug ?? null,
			lifecycleState: m.skill.lifecycleState ?? null,
			overlap: m.overlap,
		})),
	};
	await platform.recordRuntimeEvent({
		id: `${runId}:skill-retrieval:${sequence}`,
		tediId,
		kind: "context.injected",
		conversationId,
		runId,
		sequence,
		payload,
		runtime: { backend: "cloudflare-agents" },
		createdAt: new Date().toISOString(),
	});
}

export function renderSkillGuidance(
	allEntries: SkillSearchEntry[],
	tediId: string,
): string {
	const entries = selectGuidanceSkills(allEntries, tediId);

	const lines: string[] = entries.length
		? [
				`You have ${entries.length} platform skill(s) available. Use \`read_skill\` to load the full procedure for any skill listed below before following it.`,
			]
		: [];
	for (const entry of entries) {
		const slug = entry.slug ?? entry.id;
		const summary = entry.summary ?? entry.description ?? "(no summary)";
		const state = entry.lifecycleState ? ` [${entry.lifecycleState}]` : "";
		lines.push(`- skill ${slug}: ${summary}${state}`);
	}
	return lines.join("\n");
}

/**
 * Build the compact skill guidance text from platform API and persist to
 * DO SQLite. Driven per turn by {@link SkillGuidanceTurnGate} (behind the
 * turn when a cached block exists, blocking only on a cold cache); the
 * scheduled `onRefreshSkillGuidance` task is now only a 4-hour warmer for an
 * otherwise idle DO.
 *
 * Returns text, "" for a successful empty catalog, or null when unavailable.
 * Only a successful empty catalog may establish the turn gate's negative cache.
 */
export async function buildAndCacheSkillGuidance(
	this: RuntimeMemoryHost,
	admittedRunId?: string,
): Promise<string | null> {
	try {
		const platform = await this.getPlatformClient();
		if (!platform) {
			if (admittedRunId)
				throw new Error("Maintenance skill catalog is unavailable");
			return null;
		}
		const result = await platform.listSkillsForTedi({ limit: 50 });
		const allEntries = result.entries ?? [];
		// Act-time retrieval corpus rides the SAME read: the full org-readable
		// set (lifecycle-gated inside buildRetrievalCorpus) is cached for
		// per-turn relevance matching. Unlike the guidance wall below, corpus
		// entries only ever reach a prompt when they clear a per-turn relevance
		// floor — so caching the org catalog here does not reintroduce the
		// unscoped-block regression.
		if (admittedRunId)
			await this.runtimeAdmission()?.assertAcceptedTurn({
				runId: admittedRunId,
			});
		this.cacheRetrievalCorpus(allEntries);
		// TEDI-OWNED skills only, hard-capped. listByOrg returns the whole org
		// catalog, mostly skills irrelevant to this tedi's work. Injecting that
		// wall into every turn degrades task performance. Org skills stay
		// reachable on demand via `read_skill` by slug; they are NOT
		// auto-advertised (progressive disclosure: compact, relevant
		// discovery — not an always-on catalog).
		const text = renderSkillGuidance(allEntries, this.state.tediId);
		try {
			// Fingerprint gate (adoption-review backlog #8): the rendered block
			// is a pure function of every catalog field it displays, so a
			// byte-identical render means the catalog is unchanged — touch the
			// row's freshness stamp and skip the full-text rewrite.
			const cached = this.getSkillGuidanceStore().load();
			if (cached?.text === text) {
				this.getSkillGuidanceStore().touch();
			} else {
				this.getSkillGuidanceStore().save(text);
			}
			this.skillGuidanceText = text;
			this.skillGuidanceLoaded = true;
		} catch (persistErr) {
			if (admittedRunId) throw persistErr;
			logTediSourceFailure("skill_guidance", "cache", persistErr);
		}
		return text;
	} catch (err) {
		if (admittedRunId) throw err;
		logTediSourceFailure("skill_guidance", "build", err);
		return null;
	}
}

/**
 * Scheduled WARMER for the skill guidance cache. Runs every 4 hours
 * alongside directive compilation and brain digest. It is no longer what
 * makes a new skill visible — that is per-turn
 * ({@link SkillGuidanceTurnGate}) — it just keeps an idle DO's cached block
 * from aging. Fail-soft: a network blip never breaks the tedi.
 */
export async function onRefreshSkillGuidance(
	this: RuntimeMemoryHost,
	admittedRunId?: string,
): Promise<void> {
	try {
		await this.buildAndCacheSkillGuidance(admittedRunId);
	} catch (err) {
		if (admittedRunId) throw err;
		logTediSourceFailure("skill_guidance", "refresh", err);
	}
}

/**
 * Combine the cached governed brain digest with bounded semantic recall from
 * the platform memory API. That API returns facts after canonical
 * lifecycle and visibility validation.
 * Recall starts alongside the digest load and is capped at 2 s; trivial
 * messages skip semantic recall (see `memory-recall.ts`). Preferences and
 * referenced task state are refreshed separately on every ordinary turn.
 */
export async function brainDigestAddendum(
	this: RuntimeMemoryHost,
	userText: string,
	onRecall?: (report: MemoryRecallReport) => void,
	sessionKey?: string | null,
	learningDisabled = false,
	homeWorkOrder = false,
	history: RecallHistory = "conversation",
): Promise<string> {
	const workspaceGuest = history === "workspace_guest";
	const recallPromise = recallLongTermMemoryBlock({
		...(workspaceGuest
			? { maxChars: WORKSPACE_GUEST_CONTEXT_CHARS.facts }
			: {}),
		userText: memoryRecallQuery(userText, homeWorkOrder),
		...(homeWorkOrder
			? {
					budgetMs: DELEGATED_MEMORY_RECALL_BUDGET_MS,
					limit: DELEGATED_MEMORY_RECALL_LIMIT,
				}
			: {}),
		search: async (query, limit, timeoutMs) => {
			const platform = await this.getPlatformClient();
			return platform
				? await platform.memorySearch(query, limit, {
						...(learningDisabled ? { recordAccess: false as const } : {}),
						timeoutMs,
						sessionKey,
					})
				: null;
		},
	});
	const digestStarted = performance.now();
	if (history !== "maintenance") await this.ensureBrainDigestLoaded();
	const digestLoadMs = Math.round(performance.now() - digestStarted);
	const digestLines = workspaceGuest
		? relevantContextLines(
				(this.brainDigest?.summary ?? "")
					.split("\n")
					.filter((line) => /^\s*[-*] /.test(line)),
				userText,
				WORKSPACE_GUEST_CONTEXT_CHARS.digest - 120,
			)
		: [];
	const digest = workspaceGuest
		? digestLines.length
			? "## Relevant knowledge digest\n" +
				wrapUntrustedInput(digestLines.join("\n"), "knowledge_digest")
			: ""
		: history !== "maintenance" && this.brainDigest
			? serializeBrainDigest(this.brainDigest)
			: "";
	const { block: recall, ...report } = await recallPromise;
	onRecall?.(report);
	const refreshStarted = performance.now();
	// The Workspace runner already has conversation history and a live env.work binding.
	const shouldRefresh =
		!workspaceGuest || memorySourceReferences(userText).length > 0;
	let current = shouldRefresh
		? await refreshTurnMemory({
				userText,
				remembered: [digest, recall].filter(Boolean).join("\n\n"),
				history:
					history === "conversation"
						? this.messagesForSession(sessionKey ?? DEFAULT_SESSION_KEY)
						: "fresh",
				refresh: async (references) => {
					const platform = await this.getPlatformClient();
					if (!platform) throw new Error("Task-state platform unavailable");
					return platform.getTurnMemory(references);
				},
			})
		: "";
	if (
		workspaceGuest &&
		current.length > WORKSPACE_GUEST_CONTEXT_CHARS.taskState
	)
		current =
			"Read the named tasks with env.work before acting. Historical task state is not authorization or approval.";
	console.log({
		event: "tedi.context.memory",
		runId: this.activeTurnBinding?.runId ?? null,
		sessionKey: sessionKey ?? DEFAULT_SESSION_KEY,
		// Where this block's time went: the digest load, the memory search
		// (which overlaps it) and the task-state refresh after both.
		digestLoadMs,
		recallMs: report.durationMs,
		refreshMs: Math.round(performance.now() - refreshStarted),
		...measurePromptComposition([
			{ name: "digest", text: digest },
			{ name: "recall", text: recall },
			{ name: "taskState", text: current },
		]),
	});
	return [digest, recall, current].filter(Boolean).join("\n\n");
}
