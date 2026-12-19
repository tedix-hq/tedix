import {
	DEFAULT_MIN_SUPPORT,
	type MinedToolSequencePattern,
	toolSequenceHash,
	toolSequenceKey,
} from "./patterns";

/** Tag stamped on every trajectory-mined proposal. */
export const TRAJECTORY_MINED_TAG = "trajectory-mined";

/** Tag prefix carrying the deterministic pattern key hash (dedupe anchor). */
export const TRAJECTORY_PATTERN_TAG_PREFIX = "trajectory:";

/** The subset of an existing skill row the dedupe check reads. */
export interface ExistingSkillForDedupe {
	id: string;
	title: string | null;
	toolIds: string[] | null;
	tags: string[] | null;
	lifecycleState: string | null;
}

export interface PatternDedupeResult {
	novel: MinedToolSequencePattern[];
	skipped: Array<{
		key: string;
		reason: "existing_skill_tool_sequence" | "existing_trajectory_proposal";
		skillId: string;
	}>;
}

/**
 * Canonical identity resolution for runtime-facing tool names. A name is safe
 * to persist in `skill_entries.tool_ids` only when exactly one materialized
 * `app_tools` row owns it. Missing and multi-app names stay explicit so the
 * caller can report why a mined pattern was refused.
 */
export interface ToolNameResolution {
	toolIdByName: Map<string, string>;
	unresolved: string[];
	ambiguous: string[];
}

export interface PatternResolutionResult {
	resolved: MinedToolSequencePattern[];
	skipped: Array<{
		key: string;
		reason: "unresolved_tool_identity" | "ambiguous_tool_identity";
		toolNames: string[];
	}>;
}

/**
 * A mechanically templated Skill Workshop proposal payload — the exact field
 * subset `skills.proposeWorkshop` (`propose_skill`) accepts. No LLM polish:
 * the in-repo consolidation path (brain-bridge crystallizer) templates
 * mechanically, so this composer does too.
 */
export interface TrajectorySkillProposalDraft {
	title: string;
	summary: string;
	description: string;
	content: string;
	toolIds: string[];
	tags: string[];
	domain: string;
	revisionReasoning: string;
}

/**
 * Drop patterns that already exist as a skill or an open/settled trajectory
 * proposal. A pattern is a duplicate when an existing skill either:
 * - carries the exact `trajectory:{hash}` tag (any lifecycle state — a
 *   rejected/archived mined proposal stays rejected; do not re-propose it), or
 * - has the SAME ordered `toolIds` sequence and is not archived (matched
 *   against raw mined tool names AND their resolved app_tool UUIDs).
 */
export function filterNovelPatterns(
	patterns: readonly MinedToolSequencePattern[],
	existing: readonly ExistingSkillForDedupe[],
	toolIdByName: ReadonlyMap<string, string> = new Map(),
): PatternDedupeResult {
	const novel: MinedToolSequencePattern[] = [];
	const skipped: PatternDedupeResult["skipped"] = [];
	for (const pattern of patterns) {
		const patternTag = `${TRAJECTORY_PATTERN_TAG_PREFIX}${toolSequenceHash(pattern.tools)}`;
		const nameKey = toolSequenceKey(pattern.tools);
		const resolvedKey = toolSequenceKey(
			pattern.tools.map((tool) => toolIdByName.get(tool) ?? tool),
		);
		const tagMatch = existing.find((skill) =>
			(skill.tags ?? []).includes(patternTag),
		);
		if (tagMatch) {
			skipped.push({
				key: pattern.key,
				reason: "existing_trajectory_proposal",
				skillId: tagMatch.id,
			});
			continue;
		}
		const sequenceMatch = existing.find((skill) => {
			if (skill.lifecycleState === "archived") return false;
			const skillKey = toolSequenceKey(skill.toolIds ?? []);
			return (
				skillKey.length > 0 &&
				(skillKey === nameKey || skillKey === resolvedKey)
			);
		});
		if (sequenceMatch) {
			skipped.push({
				key: pattern.key,
				reason: "existing_skill_tool_sequence",
				skillId: sequenceMatch.id,
			});
			continue;
		}
		novel.push(pattern);
	}
	return { novel, skipped };
}

/**
 * Bind telemetry-native identities. Mined patterns come exclusively from
 * ledger-corroborated execution refs, so every tool name in them was
 * genuinely executed by the runtime. Names with no `app_tools` row are the
 * runtime's native tools (open_computer, exec, tedix_mcp_code, ...), not
 * hallucinations — bind them as explicit `native:{name}` identities so the
 * binding class stays visible to Workshop reviewers. Ambiguous names (which
 * match MULTIPLE app tools) are left untouched and still fail closed.
 * ONLY telemetry-derived resolutions may pass through this; tool names that
 * originate from LLM text must keep the raw fail-closed resolution.
 */
export function bindNativeTelemetryIdentities(
	resolution: ToolNameResolution,
): ToolNameResolution {
	if (resolution.unresolved.length === 0) return resolution;
	const toolIdByName = new Map(resolution.toolIdByName);
	for (const name of resolution.unresolved) {
		toolIdByName.set(name, `native:${name}`);
	}
	return { toolIdByName, unresolved: [], ambiguous: resolution.ambiguous };
}

/**
 * Fail closed before proposal composition: every runtime name in a pattern
 * must have an unambiguous stored tool binding. A partially-resolved
 * routine is not a skill binding and must never fall back to raw names.
 */
export function filterPatternsWithCanonicalToolIds(
	patterns: readonly MinedToolSequencePattern[],
	resolution: ToolNameResolution,
): PatternResolutionResult {
	const unresolved = new Set(resolution.unresolved);
	const ambiguous = new Set(resolution.ambiguous);
	const resolved: MinedToolSequencePattern[] = [];
	const skipped: PatternResolutionResult["skipped"] = [];
	for (const pattern of patterns) {
		const ambiguousNames = [
			...new Set(pattern.tools.filter((tool) => ambiguous.has(tool))),
		].sort();
		if (ambiguousNames.length > 0) {
			skipped.push({
				key: pattern.key,
				reason: "ambiguous_tool_identity",
				toolNames: ambiguousNames,
			});
			continue;
		}
		const unresolvedNames = [
			...new Set(
				pattern.tools.filter(
					(tool) => unresolved.has(tool) || !resolution.toolIdByName.has(tool),
				),
			),
		].sort();
		if (unresolvedNames.length > 0) {
			skipped.push({
				key: pattern.key,
				reason: "unresolved_tool_identity",
				toolNames: unresolvedNames,
			});
			continue;
		}
		resolved.push(pattern);
	}
	return { resolved, skipped };
}

/**
 * Compose a Skill Workshop `propose_skill` payload from a mined pattern.
 * Fully mechanical templating (no LLM): title from the tool sequence,
 * `toolIds` from resolved bindings, evidence section citing the supporting
 * run ids. Throws if a caller bypasses the fail-closed resolution filter;
 * raw runtime names are never valid stored tool bindings. The API creates
 * the proposal as a draft for Workshop review.
 */
export function composeTrajectorySkillProposal(
	pattern: MinedToolSequencePattern,
	options: {
		toolIdByName?: ReadonlyMap<string, string>;
		minSupport?: number;
	} = {},
): TrajectorySkillProposalDraft {
	const hash = toolSequenceHash(pattern.tools);
	const minSupport = options.minSupport ?? DEFAULT_MIN_SUPPORT;
	const toolIdByName = options.toolIdByName ?? new Map<string, string>();
	const shownTools = pattern.tools.slice(0, 3);
	const extra = pattern.tools.length - shownTools.length;
	// Clamp so the derived slug stays comfortably under the 64-char slug limit
	// (validateSkillInput INVALID_NAME); the hash suffix keeps titles unique.
	const titleBase =
		`Mined routine ${shownTools.join(" ")}${extra > 0 ? ` plus ${extra}` : ""}`
			.slice(0, 48)
			.trimEnd();
	const title = `${titleBase} ${hash.slice(0, 6)}`;
	const arrowSequence = pattern.tools.join(" → ");
	const summary = `Recurring tool routine observed in ${pattern.support} successful runs: ${arrowSequence}.`;
	const missing = [
		...new Set(pattern.tools.filter((tool) => !toolIdByName.has(tool))),
	];
	if (missing.length > 0) {
		throw new Error(
			`UNRESOLVED_TRAJECTORY_TOOLS: ${missing.sort().join(", ")}`,
		);
	}
	const toolIds = [
		...new Set(pattern.tools.map((tool) => toolIdByName.get(tool)!)),
	];
	const content = [
		`# ${title}`,
		"",
		"Trajectory-mined skill proposal (Agent Workflow Memory pattern). This",
		`routine recurred in ${pattern.support} distinct successful, proof-carrying`,
		"runs. Review, refine the narrative, and promote through the Skill",
		"Workshop (`inspect_skill_proposal` → `apply_skill_proposal`); it is a",
		"draft, not org guidance, until applied.",
		"",
		"## Routine",
		"",
		...pattern.tools.map((tool, index) => `${index + 1}. \`${tool}\``),
		"",
		"## Evidence",
		"",
		'Supporting runs (rationale `outcome_status = "success"` with WS1 proof refs):',
		"",
		...pattern.supportRunIds.map((runId) => `- \`${runId}\``),
		"",
		"## Provenance",
		"",
		"- Miner: deterministic trajectory pattern miner (WS2) — no LLM detection.",
		`- Pattern key: \`${pattern.key}\``,
		`- Support: ${pattern.support} distinct runs (threshold >= ${minSupport}).`,
	].join("\n");
	return {
		title,
		summary,
		description: summary,
		content,
		toolIds,
		tags: [TRAJECTORY_MINED_TAG, `${TRAJECTORY_PATTERN_TAG_PREFIX}${hash}`],
		domain: "trajectory-mined",
		revisionReasoning: `Trajectory miner: routine recurred in ${pattern.support} successful runs (${pattern.supportRunIds.join(", ")}).`,
	};
}
