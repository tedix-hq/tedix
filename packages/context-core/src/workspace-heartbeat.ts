import type { PolicyPackCronTemplate } from "./workspace-policy-pack";

export interface ExpertiseSummary {
	domainName: string | null;
	expertiseLevel: string;
	factCount: number;
	competenceScore: number;
}

/**
 * Cron template names for quick checks that benefit from full session context.
 * Other jobs run on their own schedule in isolated sessions.
 */
const HEARTBEAT_CRON_NAMES = new Set([
	"inbox-check",
	"notification-check",
	"approval-check",
	"health-pulse",
]);

export function generateHeartbeatMd(
	cronTemplates?: PolicyPackCronTemplate[],
	expertise?: ExpertiseSummary[] | null,
): string {
	const header = `# HEARTBEAT.md — Self-Reflection Guide

> All tools referenced below are accessed via the \`code\` tool using Code Mode.
> Example: \`async () => await tediobjectives.list_objectives({ status: "active" })\`
> Use \`discover.search({ query: "keyword", includeParameters: true })\` to find tools by name.

## About Heartbeat vs Cron
Heartbeat checks run every ~30 minutes in your main session — they have full conversation context and are quick monitoring tasks. Cron jobs run on precise schedules in isolated sessions — they create task records and should focus on their specific domain without side effects.

## What NOT to Learn

- Ephemeral task details (specific file paths, temporary state, in-progress work)
- Information already in your workspace files (SOUL.md, IDENTITY.md, USER.md)
- Verbatim conversation transcripts — extract the insight, not the raw text
- Speculative or unverified conclusions from a single interaction
`;

	// Expertise section — tells the tedi what it knows best so reflections naturally focus there
	let expertiseSection = "";
	if (expertise && expertise.length > 0) {
		const sorted = [...expertise].sort(
			(a, b) => b.competenceScore - a.competenceScore,
		);
		const lines = sorted.map((e) => {
			const name = e.domainName ?? "unknown";
			const score = e.competenceScore.toFixed(2);
			return `- **${name}** (${e.expertiseLevel}, ${e.factCount} facts, ${score} competence)`;
		});
		expertiseSection = `## Your Expertise — Focus Areas

Your strongest domains (from real usage). Prioritize these in reflection and learning:

${lines.join("\n")}

`;
	}

	if (!cronTemplates?.length) {
		return `${header}\n${expertiseSection}_No cron templates configured. Check your policy pack._\n`;
	}

	// Partition templates into heartbeat checks vs cron jobs
	const heartbeatTemplates: PolicyPackCronTemplate[] = [];
	const cronJobTemplates: PolicyPackCronTemplate[] = [];
	for (const t of cronTemplates) {
		if (HEARTBEAT_CRON_NAMES.has(t.name)) {
			heartbeatTemplates.push(t);
		} else {
			cronJobTemplates.push(t);
		}
	}

	const formatTitle = (name: string) =>
		name
			.split("-")
			.map((w) => w.charAt(0).toUpperCase() + w.slice(1))
			.join(" ");

	// Heartbeat section — quick monitoring checks
	let heartbeatSection = `## Heartbeat Checks (~30 min, main session)

These run frequently in your main session with full conversation context. Keep them quick — check, note, move on.

`;
	if (heartbeatTemplates.length > 0) {
		heartbeatSection += heartbeatTemplates
			.map(
				(t) => `### ${formatTitle(t.name)} (${t.schedule})\n\n${t.message}\n`,
			)
			.join("\n");
	} else {
		// Default heartbeat checks when no explicit heartbeat templates are configured
		heartbeatSection += `### Inbox & Notifications
Check for new messages, emails, and system notifications. Respond to anything urgent.

### Pending Approvals
Review any approval requests waiting for your input. Act on or escalate as needed.

### Quick Health Pulse
Glance at app health and error rates. Flag anything degraded for deeper investigation in the next cron cycle.
`;
	}

	// Cron jobs section — heavy isolated work
	let cronSection = `## Cron Jobs (scheduled, isolated sessions)

These run on precise schedules in their own sessions. Each creates task/rationale records and focuses on its specific domain. Do not mix concerns across cron jobs.

`;
	if (cronJobTemplates.length > 0) {
		cronSection += cronJobTemplates
			.map(
				(t) => `### ${formatTitle(t.name)} (${t.schedule})\n\n${t.message}\n`,
			)
			.join("\n");
	} else {
		cronSection += "_No cron job templates configured._\n";
	}

	return `${header}\n${expertiseSection}${heartbeatSection}\n${cronSection}`;
}
