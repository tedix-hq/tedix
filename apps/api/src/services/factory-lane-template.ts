/**
 * Tedix-owned factory lane templates.
 *
 * `create_factory` renders a lane skill from one of these: a SKILL.md whose
 * frontmatter declares the schedule and the `tedi` tools the lane may call,
 * plus `scripts/workflow.ts`. Runs receive their ids from the factory binding
 * through env.__RUN_CONTEXT__.factory; reusing a lane needs no source id edit.
 *
 * The `report` lane: read the project's Work, run ONE owner tedi turn, file at
 * most `maxProposals` deduplicated Work Items, append the summary to the bound
 * Output when there is one, then post a scorecard comment on the factory's
 * health item. `{probe:true}` reads only and writes nothing.
 */

import type { WorkspaceSkillRunsAt } from "@tedix/api-contract/schemas/os-workspace-schedules";
import type {
	FactoryCadence,
	FactoryTemplate,
} from "@tedix/api-contract/schemas/factories";
import {
	laneOutput,
	REPORT_LANE_TOOLS,
	reportLaneOutputTools,
	reportLaneWorkflow,
	yamlString,
} from "./factory-lane-workflow-source";
import { FACTORY_LANE_TEMPLATE_VERSION } from "./skill-factory-lane-template";

export interface FactoryLaneParams {
	slug: string;
	name: string;
	goal: string;
	cron: string;
	ownerTediId: string;
	projectId: string;
	objectiveId: string;
	healthWorkItemId: string;
	workspaceId: string | null;
	maxProposals: number;
	cadence: FactoryCadence;
	runsAt?: WorkspaceSkillRunsAt;
	/** The Output each run appends to; a null id is created by the first run. */
	output: { id: string | null; title: string | null; kind: string } | null;
}

export interface RenderedFactoryLane {
	title: string;
	description: string;
	summary: string;
	content: string;
	files: Record<string, string>;
}

/** "Docs" → "Docs factory"; a name that already ends in "factory" stays as is. */
export function factoryTitle(name: string): string {
	return /\bfactory$/i.test(name.trim()) ? name.trim() : `${name} factory`;
}

function reportLane(params: FactoryLaneParams): RenderedFactoryLane {
	const title = factoryTitle(params.name);
	const output = laneOutput(params.output);
	const outputName = output ? `"${output.title ?? output.id}"` : "";
	const description = `${title} lane: reads the project's Work, asks the owner tedi for at most ${params.maxProposals} new proposals toward the goal, files them as deduplicated Work Items${output ? `, appends the summary to the ${output.kind} ${outputName}` : ""} and posts a scorecard on the health item.`;
	const osTools = reportLaneOutputTools(params.output);
	const summary = `Scheduled ${title} lane (report template).`;
	const content = `---
name: ${params.slug}
description: ${yamlString(description)}
audience: ["tedi"]${params.runsAt ? `\nrunsAt: ${JSON.stringify(params.runsAt)}` : ""}
capabilities:
  network: false
  mcp:
    tedi: [${REPORT_LANE_TOOLS.join(", ")}]${osTools.length ? `\n    os: [${osTools.join(", ")}]` : ""}
  schedule:
    cron: ${yamlString(params.cron)}
    params: {}
---

# ${title}

Goal: ${params.goal}

Built by \`create_factory\` from the Tedix \`report\` lane using the versioned
\`factory-lane\` template v${FACTORY_LANE_TEMPLATE_VERSION}. Each run:

1. Reads the Work already in the factory's project.
2. Runs one turn of the owner tedi with the goal and that Work.
3. Files at most ${params.maxProposals} new Work Items. A proposal whose title
   matches existing Work, or whose \`sourceIntentId\` already exists, is skipped.
${
	output
		? `4. Appends the owner's summary to the ${output.kind} ${outputName}${output.id ? ` (\`${output.id}\`)` : ", created by the first run when the Workspace has none"}: ${output.kind === "sheet" ? "one row" : "a dated section"} per run. The run's id marks it, so a retried write adds nothing.
5.`
		: "4."
} Posts a scorecard comment on the factory's health Work Item.

A run whose owner turn returns no report fails after posting its scorecard, so
\`inspect_factory_health\` reports it as failing rather than idle.

Run it with \`{ "probe": true }\` to prove the tool path: a probe reads the
project's Work and writes nothing.

Binding: project \`${params.projectId}\`, objective \`${params.objectiveId}\`,
health item \`${params.healthWorkItemId}\`, owner tedi \`${params.ownerTediId}\`${params.workspaceId ? `, Workspace \`${params.workspaceId}\`` : ""}.
`;
	return {
		title,
		description,
		summary,
		content,
		files: { "scripts/workflow.ts": reportLaneWorkflow(params) },
	};
}

export function renderFactoryLane(
	template: FactoryTemplate,
	params: FactoryLaneParams,
): RenderedFactoryLane {
	switch (template) {
		case "report":
			return reportLane(params);
	}
}
