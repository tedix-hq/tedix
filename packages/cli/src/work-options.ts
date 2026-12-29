import type { CliOptions } from "./shared";
import { requireValue } from "./option-values";

const valueOptions = {
	"--as": "workAs",
	"--repo-key": "workRepoKey",
	"--changes-from": "workChangesFrom",
	"--project": "workProject",
	"--parent": "workParent",
	"--epic": "workEpic",
	"--disposition": "workDisposition",
	"--reason": "workReason",
	"--of": "workOf",
	"--note": "workNote",
	"--event": "workEvent",
	"--campaign": "workCampaign",
	"--content-ids": "workContentIds",
	"--valid-until": "workValidUntil",
	"--evidence": "workEvidence",
	"--edit": "workEditComment",
	"--delete": "workDeleteComment",
	"--done-when": "workDoneWhen",
	"--task-contract": "workTaskContract",
	"--input": "workInput",
	"--outcome": "workOutcome",
	"--claim-key": "workClaimKey",
	"--evidence-kind": "workEvidenceKind",
	"--evidence-media-type": "workEvidenceMediaType",
	"--evidence-label": "workEvidenceLabel",
	"--evidence-metadata": "workEvidenceMetadata",
	"--title": "workTitle",
	"--expected-work-item-version": "workExpectedVersion",
	"--risk": "workRisk",
	"--description-file": "workDescriptionFile",
	"--task-deadline": "workTaskDeadline",
	"--desc": "workDesc",
	"--description": "workDesc",
	"--kind": "workKind",
	"--since": "workSince",
	"--until": "workUntil",
	"--changed-since": "workChangedSince",
	"--changed-until": "workChangedUntil",
	"--readiness": "workReadiness",
	"--priority": "workPriority",
	"--review-policy": "workReviewPolicy",
	"--approval-reviewer": "workApprovalReviewer",
	"--objective": "workObjective",
	"--class": "workClass",
	"--expires": "workExpires",
	"--executor": "workExecutor",
	"--model": "workModel",
	"--executor-tedi": "workExecutorTedi",
	"--worktree-root": "workWorktreeRoot",
	"--session": "workSession",
	// `work delegate`: how the brief travels, its target, and settlement.
	"--via": "workVia",
	"--to": "workTo",
	"--done": "workDone",
	"--host": "workHost",
	// `tedix who`: which files to check, and how far back.
	"--paths": "whoPaths",
	"--hours": "whoHours",
} as const;

export function workOptionNames(): string[] {
	return [
		...Object.keys(valueOptions),
		"--body",
		"--message",
		"--text",
		"--mine",
		"--no-deliver",
		"--path",
		"--tool",
		"--commit",
		"--worktree",
		"--session-run",
		"--lane",
		"--interrupt",
		"--operator-override",
		"--launch",
		"--contradicts",
		"--changes-question",
		"--renew-purpose",
		"--only-executor",
	];
}

/** Consume one work option; return its final argv index, or undefined. */
export function parseWorkOption(
	args: string[],
	index: number,
	options: CliOptions,
): number | undefined {
	const arg = args[index];
	if (arg && Object.hasOwn(valueOptions, arg)) {
		const field = valueOptions[arg as keyof typeof valueOptions];
		options[field] = requireValue(arg, args[index + 1]);
		return index + 1;
	}
	switch (arg) {
		// `tedix work` verb-group flags.
		case "--mine":
			options.workMine = true;
			break;
		// `work interaction-respond`: a closure, never delivered to the session.
		case "--no-deliver":
			options.workNoDeliver = true;
			break;
		// Literal paths remain separate, including embedded spaces.
		case "--path":
			(options.workPaths ??= []).push(requireValue(arg, args[++index]));
			break;
		// `work rules`: each tool or command the Work used.
		case "--tool":
			(options.workTools ??= []).push(requireValue(arg, args[++index]));
			break;
		// Repeatable: one settlement can name every commit it shipped.
		case "--commit":
			(options.workCommits ??= []).push(requireValue(arg, args[++index]));
			break;
		// `tedix work create` guided-creation flags.
		case "--worktree":
			options.workWorktree = true;
			break;
		case "--session-run":
		case "--lane":
			options.workLane = true;
			break;
		// `work message`: apply the follow-up now instead of after the turn.
		case "--interrupt":
			options.workInterrupt = true;
			break;
		case "--operator-override":
			options.workOperatorOverride = true;
			break;
		case "--launch":
			options.workLaunch = true;
			break;
		// An explicit comment observation may contradict the settled claim.
		case "--contradicts":
			options.workContradicts = true;
			break;
		// A comment that must stop an answer to an open question.
		case "--changes-question":
			options.workChangesQuestion = true;
			break;
		// `work edit`: owner renewal of a lapsed purpose window.
		case "--renew-purpose":
			options.workRenewPurpose = true;
			break;
		// `work create`: runners never move the task to another tool.
		case "--only-executor":
			options.workOnlyExecutor = true;
			break;

		default:
			return undefined;
	}
	return index;
}
