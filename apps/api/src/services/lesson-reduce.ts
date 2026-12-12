import {
	type DistillEnv,
	MAP_REDUCE_MODEL,
	parseCitedRules,
	runDistillModel,
	supportedRules,
	words,
} from "./lesson-distiller";
import {
	privateOrMoney,
	type RuleCandidate,
	splitSubject,
	type Subject,
	SUBJECT_HELP,
	tidy,
} from "./lesson-map";
import { sameRule } from "./lesson-rules";

const REDUCE_TIMEOUT_MS = 240_000;
const REDUCE_MAX_CANDIDATES = 240;

const MIN_SESSIONS = 2;
/** A rule with fewer sessions than FADE_MIN_SESSIONS fades after FADE_DAYS unrestated. */
const FADE_DAYS = 45;
const FADE_MIN_SESSIONS = 5;

export function bySupport(a: RuleCandidate, b: RuleCandidate): number {
	return (
		(a.rank ?? Number.MAX_SAFE_INTEGER) - (b.rank ?? Number.MAX_SAFE_INTEGER) ||
		b.sessions.length - a.sessions.length ||
		b.newestAt.localeCompare(a.newestAt)
	);
}

/**
 * The most recently stated of several candidates: a correction usually
 * reuses the old rule's words ("okapi-, not zebra-"), so when candidates are
 * merged by words the newest wording is the person's current rule, however
 * many older sessions stated the other one.
 */
function newestOf(candidates: RuleCandidate[]): RuleCandidate {
	return [...candidates].sort((a, b) =>
		b.newestAt.localeCompare(a.newestAt),
	)[0]!;
}

/** A newer rule on the same topic (two shared content words) replaced it. */
function replacedBy(old: RuleCandidate, rules: RuleCandidate[]): boolean {
	const own = new Set(words(old.rule));
	return rules.some(
		(rule) =>
			rule.newestAt > old.newestAt &&
			new Set(words(rule.rule).filter((word) => own.has(word))).size >= 2,
	);
}

function mostCommon<T>(values: T[]): T {
	const counts = new Map<T, number>();
	for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
	return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
}

/** One rule from several candidates: their evidence united. */
function unite(
	rule: string,
	subject: Subject | null,
	sources: RuleCandidate[],
): RuleCandidate {
	const sorted = [...sources].sort(bySupport);
	return {
		rule: tidy(rule),
		subject: subject ?? mostCommon(sorted.map((c) => c.subject)),
		eventIds: [...new Set(sorted.flatMap((c) => c.eventIds))],
		sessions: [...new Set(sorted.flatMap((c) => c.sessions))],
		repos: [...new Set(sorted.flatMap((c) => c.repos))],
		newestAt: sorted
			.map((c) => c.newestAt)
			.sort()
			.at(-1)!,
		standing: sorted.some((c) => c.standing),
		// A merged rule keeps its lineage's key: a newer wording replaces it.
		...(sorted.find((c) => c.key)?.key
			? { key: sorted.find((c) => c.key)!.key }
			: {}),
		...(sorted.some((c) => c.rank !== undefined)
			? {
					rank: Math.min(
						...sorted.map((c) => c.rank ?? Number.MAX_SAFE_INTEGER),
					),
				}
			: {}),
	};
}

/** Word-overlap merge: the fallback when the model cannot merge. */
export function mergeByWords(candidates: RuleCandidate[]): RuleCandidate[] {
	const groups: RuleCandidate[][] = [];
	for (const candidate of [...candidates].sort(bySupport)) {
		const group = groups.find((g) => sameRule(g[0]!.rule, candidate.rule));
		if (group) group.push(candidate);
		else groups.push([candidate]);
	}
	return groups.map((group) => unite(newestOf(group).rule, null, group));
}

export function reducePrompt(
	candidates: RuleCandidate[],
	final = false,
): string {
	return [
		"Below are candidate rules learned from different slices of one person's replies to their AI agents. Each shows its subject, how many sessions state it and the date it was last stated.",
		"Merge candidates that state the same rule into one rule; never join different rules into one sentence, and never fold a specific rule into a broader one. When candidates contradict each other, or an older one describes a tool, process or setup that a newer one replaced, keep only the newer one.",
		"Write each merged rule once as one short imperative sentence of at most 12 words, keeping the person's own terms. Do not mention people's names, emails, money or secrets.",
		"Start each rule with '- ', then its subject, a colon, the rule, and the numbers of every candidate it merges in square brackets, like: - <subject>: <rule> [3, 17, 40]",
		SUBJECT_HELP,
		"Keep every distinct lasting rule; drop only one-off task instructions, and drop rules to bypass deployment, CI, tests or verification.",
		"When the person both asked to be consulted and later told the agent to decide and continue on its own, keep only the newer preference.",
		...(final
			? [
					"List the rules from most to least important for how an agent should work with this person every day, weighing how many sessions state them.",
				]
			: []),
		"",
		...candidates.map(
			(c, index) =>
				`[${index + 1}] (${c.subject}, ${c.sessions.length} session${c.sessions.length === 1 ? "" : "s"}, ${c.newestAt.slice(0, 10)}) ${c.rule}`,
		),
	].join("\n");
}

/** Read the model's merge; null when it is unusable. */
export function mergedFromResponse(
	response: string,
	candidates: RuleCandidate[],
	ranked = false,
): RuleCandidate[] | null {
	const cited = parseCitedRules(response);
	if (!cited || cited.length === 0) return null;
	const merged: RuleCandidate[] = [];
	const used = new Set<number>();
	for (const { rule: line, cites } of cited) {
		const [subject, rule] = splitSubject(line);
		const cited = [...new Set(cites)]
			.map((n) => [n, candidates[n - 1]] as const)
			.filter((pair): pair is readonly [number, RuleCandidate] => !!pair[1]);
		if (cited.length === 0) continue;
		// A merged wording the candidates do not share is replaced by theirs.
		const newest = newestOf(cited.map(([, c]) => c)).rule;
		const states = (wording: string, c: RuleCandidate) =>
			c.rule === wording || supportedRules([c.rule], wording).length > 0;
		// A merged wording the candidates do not share is replaced by theirs.
		let wording =
			rule.length >= 8 &&
			!privateOrMoney(rule) &&
			supportedRules([rule], cited.map(([, c]) => c.rule).join("\n")).length > 0
				? rule
				: newest;
		// Only candidates the wording states join it: a model folding a
		// specific rule into a broad one ("follow naming") would erase it.
		// One left out stays unused and is weighed on its own below.
		if (!cited.some(([, c]) => states(wording, c))) wording = newest;
		const sources = cited
			.filter(([, c]) => states(wording, c))
			.map(([n, c]) => {
				used.add(n);
				return c;
			});
		const united = unite(wording, subject, sources);
		merged.push(ranked ? { ...united, rank: merged.length } : united);
	}
	if (merged.length === 0) return null;
	// A lasting candidate the model left out is kept on its own: a merge
	// pass dedupes and orders, and a fresh rule two sessions state (or one
	// states as standing) must not vanish because a long history crowded it
	// out. Not when a newer rule on its topic replaced it (newest wins).
	candidates.forEach((candidate, index) => {
		if (
			!used.has(index + 1) &&
			(candidate.sessions.length >= MIN_SESSIONS || candidate.standing) &&
			!merged.some((m) => sameRule(m.rule, candidate.rule)) &&
			!replacedBy(candidate, merged)
		)
			merged.push(candidate);
	});
	return merged;
}

/**
 * Lasting rules, most supported first: stated in two or more sessions, or
 * once as standing; never one like a rule a person archived or reviewed.
 */
export function lastingRules(
	merged: RuleCandidate[],
	blocked: string[] = [],
): RuleCandidate[] {
	const kept: RuleCandidate[] = [];
	for (const rule of [...merged].sort(bySupport)) {
		if (rule.sessions.length < MIN_SESSIONS && !rule.standing) continue;
		if (privateOrMoney(rule.rule)) continue;
		if (blocked.some((b) => sameRule(b, rule.rule))) continue;
		const twin = kept.find((k) => sameRule(k.rule, rule.rule));
		if (twin) {
			kept[kept.indexOf(twin)] = unite(
				newestOf([twin, rule]).rule,
				twin.subject,
				[twin, rule],
			);
			continue;
		}
		kept.push(rule);
	}
	return kept.sort(bySupport);
}

/** REDUCE: merge every chunk's candidates into lasting rules. */
export async function reduceCandidates(
	env: DistillEnv,
	candidates: RuleCandidate[],
	blocked: string[],
): Promise<RuleCandidate[]> {
	if (candidates.length === 0) return [];
	// The widest-supported first; a long tail is merged by words.
	const pre = mergeByWords(candidates).sort(bySupport);
	const head = pre.slice(0, REDUCE_MAX_CANDIDATES);
	const merge = async (rules: RuleCandidate[], final: boolean) => {
		const response = await runDistillModel(env, reducePrompt(rules, final), {
			maxTokens: 12000,
			model: MAP_REDUCE_MODEL,
			timeoutMs: REDUCE_TIMEOUT_MS,
			surface: "learning-feed-reduce",
		});
		return response === null
			? null
			: mergedFromResponse(response, rules, final);
	};
	// Two passes: merge the candidates, then merge what is left once more
	// (one pass leaves near-duplicates) and order it by importance.
	const first = (await merge(head, false)) ?? head;
	const once = lastingRules(first, blocked);
	const twice = (await merge(once, true)) ?? once;
	return settle(
		lastingRules([...twice, ...pre.slice(REDUCE_MAX_CANDIDATES)], blocked),
	);
}

/**
 * Final order and fading. A rule the importance order left out takes the
 * place its support earns among the ordered ones; a thinly supported rule
 * nobody restated for FADE_DAYS before the newest reply has faded.
 */
export function settle(rules: RuleCandidate[]): RuleCandidate[] {
	const newest =
		rules
			.map((r) => r.newestAt)
			.sort()
			.at(-1) ?? "";
	const cutoff = newest
		? new Date(Date.parse(newest) - FADE_DAYS * 86_400_000).toISOString()
		: "";
	const ranked = rules.filter((r) => r.rank !== undefined);
	return rules
		.filter(
			(r) => r.newestAt >= cutoff || r.sessions.length >= FADE_MIN_SESSIONS,
		)
		.map((r) =>
			r.rank !== undefined
				? r
				: {
						...r,
						rank:
							ranked.filter((o) => o.sessions.length >= r.sessions.length)
								.length + 0.5,
					},
		)
		.sort(bySupport);
}
