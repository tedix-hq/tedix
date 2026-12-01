/**
 * Organization rules learned from past incidents, matched against what one
 * piece of Work touched. Rules are organization data (area metadata); this
 * module only decides which of them apply, so the API and the CLI agree.
 *
 * Matching is plain: path globs, case-insensitive substrings and Work kinds.
 * Rule text never becomes a regular expression, because any member can write it.
 */
import { glob } from "./situational-recall";

export interface WorkRuleMatcher {
	/** Files or documents the Work changed, as globs. */
	paths?: string[];
	/** Text the Work added, optionally only in changes whose path matches `in`. */
	added?: { contains: string[]; in?: string[] };
	/** Words in the Work's title, description or accepted outcome. */
	text?: string[];
	/** Tools or commands the Work used. */
	tools?: string[];
	/** Only Work of these kinds; any kind when empty. */
	kinds?: string[];
}

export interface WorkRuleCandidate {
	state?: string;
	match: WorkRuleMatcher;
}

export interface WorkRuleSituation {
	kind?: string;
	/** Title, description and accepted outcome of the Work. */
	text: string;
	changes: { path: string; added?: string }[];
	tools: string[];
}

const MAX_REASONS = 3;

function normalPath(path: string): string {
	return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

function containsAny(haystack: string, needles: string[]): string | undefined {
	const lower = haystack.toLowerCase();
	return needles.find(
		(needle) => needle.trim() && lower.includes(needle.trim().toLowerCase()),
	);
}

/** Why a rule applies to this Work; empty when it does not. */
export function workRuleReasons(
	match: WorkRuleMatcher,
	situation: WorkRuleSituation,
): string[] {
	if (
		match.kinds?.length &&
		!(situation.kind && match.kinds.includes(situation.kind))
	)
		return [];
	const reasons: string[] = [];
	const changes = situation.changes.map((change) => ({
		...change,
		path: normalPath(change.path),
	}));
	const pathGlobs = (match.paths ?? []).map(glob);
	for (const change of changes) {
		if (reasons.length >= MAX_REASONS) break;
		if (pathGlobs.some((pattern) => pattern.test(change.path)))
			reasons.push(`changed ${change.path}`);
	}
	if (match.added?.contains.length) {
		const within = (match.added.in ?? []).map(glob);
		for (const change of changes) {
			if (reasons.length >= MAX_REASONS) break;
			if (!change.added) continue;
			if (within.length && !within.some((pattern) => pattern.test(change.path)))
				continue;
			const found = containsAny(change.added, match.added.contains);
			if (found) reasons.push(`added "${found}" in ${change.path}`);
		}
	}
	const word = match.text?.length
		? containsAny(situation.text, match.text)
		: undefined;
	if (word) reasons.push(`the Work mentions "${word}"`);
	const tool = match.tools?.length
		? situation.tools.find((used) => containsAny(used, match.tools!))
		: undefined;
	if (tool) reasons.push(`used ${tool}`);
	return reasons;
}

/** Active rules that apply to this Work, each with the reasons it applies. */
export function matchWorkRules<T extends WorkRuleCandidate>(
	rules: T[],
	situation: WorkRuleSituation,
): { rule: T; reasons: string[] }[] {
	return rules
		.filter((rule) => (rule.state ?? "active") === "active")
		.map((rule) => ({ rule, reasons: workRuleReasons(rule.match, situation) }))
		.filter((matched) => matched.reasons.length > 0);
}
