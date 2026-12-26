export const REVISIONS_USAGE =
	"tedix skill revisions <skillUuid|slug> [--compare <a> <b>] [--json]";

export function skillUsage(): string {
	return [
		"tedix skill — manage reusable organization skills",
		"",
		"Verbs:",
		"  tedix skill list [--limit <n>] [--json]   skills in use, without archived ones",
		"  tedix skill find <query> [--limit <n>] [--json]   search all, archived too",
		"  tedix skill show <skillUuid|slug> [--file SKILL.md|<path>] [--json]   read a skill",
		`  ${REVISIONS_USAGE}`,
		"  tedix skill schedule <skillUuid|slug> [--json]",
		"  tedix skill pause <skillUuid|slug> [--json]  stop the skill's schedule (keeps cron and params)",
		"  tedix skill resume <skillUuid|slug> [--json]  start a paused schedule again (does not run now)",
		"  tedix skill edit <skillUuid> --file SKILL.md [--file scripts/workflow.ts ...] [--reason <text>] [--json]",
		"  tedix skill run <skillUuid> [--watch[=secs]] [--param k=v] [--params '<json>'] [--json]",
		"  tedix skill status <runId> [--watch[=secs]] [--json]",
		"  tedix skill cancel <runId> [--reason <text>] [--json]",
		"  tedix skill inspect <runId> [--limit <n>] [--json]",
		"  tedix skill artifacts <runId> [--save <dir>] [--json]",
		"  tedix skill runs [--limit <n>] [--json]",
		"  tedix skill failed [--json]   list recent retryable failures and their failed steps",
		"  tedix skill reliability <skillUuid|slug> [--json]",
		"",
		"Skills are persistent, revisioned capabilities. `skill run` uses the same",
		"durable execution path as `flow run --skill`; it never creates a draft.",
		"`skill inspect` lists a run's steps, failed first, without step output;",
		"`tedix flow inspect <runId>` returns the full evidence.",
		"`skill revisions` lists revisions from recent runs and compares their pinned SKILL.md and scripts/workflow.ts.",
		"`skill edit` writes a new revision: SKILL.md replaces the content, other",
		"files are added or replaced by their path relative to SKILL.md.",
		"Use `tedix flow run --file <plan.ts>` for a one-off authored flow and",
		"`tedix workflow ...` to observe the execution engine.",
	].join("\n");
}
