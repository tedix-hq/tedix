import { cancelSkillRun, runFlowCommand } from "./flow";
import { FLOW_EXIT_FAIL } from "./flow-context";
import { errorText } from "./format-trace-inspect";
import { runSkillArtifacts } from "./skill-artifacts";
import { listSkills, showRevisions, showSkill } from "./skill-catalog";
import type { SkillContext } from "./skill-context";
import { editSkill } from "./skill-edit";
import { requireUuid } from "./skill-gateway";
import {
	inspectRun,
	listFailedRuns,
	listRuns,
	showReliability,
} from "./skill-runs";
import { controlSchedule, showSchedule } from "./skill-schedule";
import { skillUsage } from "./skill-usage";

export async function runSkillCommand(
	args: string,
	ctx: SkillContext,
): Promise<number> {
	const [verb = "", ...rest] = args.trim().split(/\s+/).filter(Boolean);
	const target = rest[0] ?? "";
	try {
		switch (verb) {
			case "":
			case "help":
				console.log(skillUsage());
				return 0;
			case "list":
				return await listSkills(ctx);
			case "find":
				if (!rest.length) throw new Error("Usage: tedix skill find <query>");
				return await listSkills(ctx, rest.join(" ").slice(0, 120));
			case "show":
				if (!target)
					throw new Error("Usage: tedix skill show <skillUuid|slug>");
				return await showSkill(ctx, target);
			case "revisions":
				return await showRevisions(ctx, rest);
			case "schedule":
				if (!target)
					throw new Error("Usage: tedix skill schedule <skillUuid|slug>");
				return await showSchedule(ctx, target);
			case "pause":
			case "resume":
				if (!target)
					throw new Error(`Usage: tedix skill ${verb} <skillUuid|slug>`);
				return await controlSchedule(ctx, target, verb);
			case "edit":
				if (!target)
					throw new Error(
						"Usage: tedix skill edit <skillUuid> --file SKILL.md [--file <path> ...]",
					);
				return await editSkill(ctx, target);
			case "run":
				if (!target) throw new Error("Usage: tedix skill run <skillUuid>");
				requireUuid(target, "skill run");
				if (ctx.flow.file !== undefined)
					throw new Error(
						"skill run does not accept --file; use tedix flow run --file <plan.ts>",
					);
				return await runFlowCommand("run", {
					...ctx,
					flow: { ...ctx.flow, skill: target },
				});
			case "status":
				return await runFlowCommand(`status ${target}`, ctx);
			case "cancel":
				if (rest.length !== 1)
					throw new Error(
						"Usage: tedix skill cancel <runId> [--reason <text>]",
					);
				return await cancelSkillRun(ctx, target);
			case "inspect":
				return await inspectRun(ctx, target);
			case "artifacts":
				if (rest.length !== 1)
					throw new Error(
						"Usage: tedix skill artifacts <runId> [--save <dir>] [--json]",
					);
				return await runSkillArtifacts(ctx, target);
			case "runs":
				return await listRuns(ctx);
			case "failed":
				if (target) throw new Error("Usage: tedix skill failed [--json]");
				return await listFailedRuns(ctx);
			case "reliability":
				if (rest.length !== 1)
					throw new Error(
						"Usage: tedix skill reliability <skillUuid|slug> [--json]",
					);
				return await showReliability(ctx, target);
			default:
				throw new Error(
					verb === "read"
						? `unknown skill verb "read". To read a skill: tedix skill show ${target || "<slug>"}`
						: `unknown skill verb "${verb}" — expected list, find, show, revisions, schedule, pause, resume, edit, run, status, cancel, inspect, artifacts, runs, failed, or reliability`,
				);
		}
	} catch (error) {
		console.error(errorText(error));
		return FLOW_EXIT_FAIL;
	}
}
