import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import type { SkillLifecycleState } from "@tedix/api-contract/schemas/skill-lifecycle-schemas";
import type { SkillSchedule } from "@tedix/api-contract/schemas/skill-run-schemas";
import type {
	WorkflowDefinition,
	WorkflowDefinitionDriftStatus,
	WorkflowDefinitionHealthStatus,
} from "@tedix/api-contract/contracts/workflows";
import type { ChipTone } from "@/components/skill-chip";
import { formatCount, humanize, sentenceCase } from "@/lib/format";
import { localScheduleText, scheduleInWords } from "@/lib/skill-schedule-words";
import type { SkillsSearch } from "@/lib/skills-search";

export const CATALOG_VIEW_LABELS: Record<SkillsSearch["catalogView"], string> =
	{
		reusable: "Reusable skills",
		lessons: "Learned lessons",
		scripts: "One-off scripts",
	};

export type SkillListFilter = "current" | "archived" | "low-quality";
export const SKILL_LIST_FILTER_OPTIONS: readonly SkillListFilter[] = [
	"current",
	"archived",
	"low-quality",
];
export const SKILL_LIST_FILTER_LABELS: Record<SkillListFilter, string> = {
	current: "Current skills",
	archived: "Including archived",
	"low-quality": "Low quality",
};
export const SKILL_GROUPING_LABELS: Record<SkillsSearch["groupBy"], string> = {
	none: "No grouping",
	folder: "Group by folder",
};

export function skillCatalogTitle(
	title: string,
	view: SkillsSearch["catalogView"],
) {
	if (view === "scripts" && /^[a-z0-9]+(?:[-_][a-z0-9]+)+$/i.test(title))
		return sentenceCase(title.replaceAll("-", " "));
	if (view !== "lessons" || title.length <= 64) return title;
	const firstClause = title.split(/[;:]/, 1)[0] ?? title;
	if (firstClause.length <= 64) return firstClause;
	return `${title.slice(0, 64).replace(/\s+\S*$/, "")}…`;
}

export function lifecycleTone(
	state: SkillLifecycleState | null | undefined,
): ChipTone {
	switch (state) {
		case "active":
			return "active";
		case "proven":
		case "crystallized":
			return "done";
		case "stale":
			return "warn";
		case "archived":
			return "blocked";
		default:
			// draft, plus legacy rows with no lifecycle yet.
			return "neutral";
	}
}

/**
 * Executable = the skill backs a `dynamic_skill` workflow definition. The
 * summary catalog listing nulls `files`, so `scripts/workflow.ts` presence
 * cannot be read there — the honest source is the workflow-definition
 * catalog, which projects exactly those skills as `dynamic_skill`.
 */
export function executableSkillIds(
	definitions: readonly WorkflowDefinition[],
): Set<string> {
	const ids = new Set<string>();
	for (const definition of definitions) {
		if (definition.kind === "dynamic_skill") ids.add(definition.skillId);
	}
	return ids;
}

export function skillOwnerLabel(
	skill: Pick<SkillEntry, "tediId">,
	tediNames: Record<string, string> = {},
): string {
	if (!skill.tediId) return "Shared with everyone";
	return tediNames[skill.tediId] ?? "a tedi";
}

/** Usage evidence from the catalog counters — honest "no runs" over a fake 0%. */
export function evidenceLabel(
	skill: Pick<SkillEntry, "successCount" | "failureCount">,
): string {
	const total = skill.successCount + skill.failureCount;
	if (total === 0) return "no recorded uses";
	const parts = [
		`${formatCount(skill.successCount)} ${
			skill.successCount === 1 ? "success" : "successes"
		}`,
	];
	if (skill.failureCount > 0) {
		parts.push(
			`${formatCount(skill.failureCount)} ${
				skill.failureCount === 1 ? "failure" : "failures"
			}`,
		);
	}
	return parts.join(" · ");
}

export function healthTone(status: WorkflowDefinitionHealthStatus): ChipTone {
	switch (status) {
		case "healthy":
			return "done";
		case "active":
			return "active";
		case "attention":
			return "warn";
		case "degraded":
			return "blocked";
		default:
			// dormant and unknown are neutral facts, not alarms.
			return "neutral";
	}
}

/** Missing history is explicitly not failure — `unobserved` stays neutral. */
export function driftTone(status: WorkflowDefinitionDriftStatus): ChipTone {
	switch (status) {
		case "in_sync":
			return "done";
		case "unobserved":
		case "not_applicable":
			return "neutral";
		case "missing_execution_surface":
			return "blocked";
		default:
			// unexecuted_revision, unknown_revision, revision_mismatch
			return "warn";
	}
}

export function workflowMetaLabel(
	definition: WorkflowDefinition,
	tediNames: Record<string, string> = {},
): string {
	if (definition.kind === "static_platform") {
		return `${humanize(definition.workflowType)} · ${definition.binding}`;
	}
	const owner = definition.tediId
		? (tediNames[definition.tediId] ?? "a tedi")
		: "Shared with everyone";
	return `${definition.skillSlug ?? definition.skillId} · rev ${
		definition.skillRevision
	} · ${owner}`;
}

/** What a workflow row shows by default: who owns it, not its internal ids. */
export function workflowSummaryLabel(
	definition: WorkflowDefinition,
	tediNames: Record<string, string> = {},
): string {
	if (definition.kind === "static_platform") {
		return humanize(definition.workflowType);
	}
	return definition.tediId
		? (tediNames[definition.tediId] ?? "a tedi")
		: "Shared with everyone";
}

/** Internal identity of a skill row (slug, revision, pace layer), kept for its tooltip. */
export function skillDetailLabel(skill: SkillEntry): string {
	const parts = [
		`${skill.slug ?? skill.id.slice(0, 8)} · rev ${skill.revision}`,
	];
	if (skill.paceLayer) parts.push(`${humanize(skill.paceLayer)} layer`);
	return parts.join(" · ");
}

/**
 * One chip summarizing a workflow's manifest-owned schedules: enabled beats
 * disabled, and a lastError/budget block on an enabled schedule warns.
 */
export function scheduleSummary(
	schedules: readonly SkillSchedule[],
	options: { timeZone?: string; locale?: string } = {},
): { tone: ChipTone; label: string } | null {
	if (schedules.length === 0) return null;
	const enabled = schedules.filter((schedule) => schedule.enabled);
	if (enabled.length === 0) {
		return {
			tone: "neutral",
			label:
				schedules.length === 1
					? "schedule off"
					: `${schedules.length} schedules off`,
		};
	}
	const failing = enabled.some(
		(schedule) =>
			schedule.lastError != null || schedule.lastBudgetBlockedAt != null,
	);
	const first = enabled[0];
	// The stored expression stays out of the chip; the cadence reads in words.
	const cadence = first
		? first.runsAt
			? localScheduleText(first.runsAt, options.locale ?? "en-US")
			: scheduleInWords(first.cron, options.timeZone ?? "UTC", {
					locale: options.locale ?? "en-US",
				}).text
		: null;
	const label =
		enabled.length === 1 && first
			? `scheduled${cadence ? ` · ${cadence}` : ""}`
			: `${enabled.length} schedules`;
	return { tone: failing ? "warn" : "active", label };
}

/** Share of recorded uses that succeeded, or null when none are recorded. */
export function skillSuccessRate(
	skill: Pick<SkillEntry, "successCount" | "failureCount">,
): number | null {
	const total = skill.successCount + skill.failureCount;
	return total === 0 ? null : skill.successCount / total;
}

export type SkillFolderGroup = { path: string | null; skills: SkillEntry[] };

/**
 * Group the current page by folder. Folder paths are presentation metadata
 * only; the skill slug remains untouched. Skills outside a folder come last.
 */
export function groupSkillsByFolder(
	entries: readonly SkillEntry[],
): SkillFolderGroup[] {
	const groups = new Map<string | null, SkillEntry[]>();
	for (const skill of entries) {
		const path = skill.folderPath || null;
		const group = groups.get(path);
		if (group) group.push(skill);
		else groups.set(path, [skill]);
	}
	return [...groups.entries()]
		.map(([path, skills]) => ({ path, skills }))
		.sort((left, right) => {
			if (left.path === right.path) return 0;
			if (left.path === null) return 1;
			if (right.path === null) return -1;
			return left.path.localeCompare(right.path);
		});
}

export function folderLabel(path: string | null): string {
	if (!path) return "Not in a folder";
	return path
		.split("/")
		.map((segment) => humanize(segment))
		.join(" / ");
}
