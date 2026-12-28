import * as z from "zod";
import type { WorkExecutor } from "../schemas/work-execution";
import { workExecutorLabel } from "./work-executor-label";

/** Why a queued task waits for an agent's usage allowance, and until when. */
export const WorkUsageHoldSchema = z.object({
	explanation: z.string(),
	retryAt: z.iso
		.datetime()
		.describe(
			"About when the first of these agents may take new tasks again. The runner checks by itself.",
		),
});
export type WorkUsageHold = z.infer<typeof WorkUsageHoldSchema>;

/** How the runner's note on a held task starts (runner-placement-holds.ts). */
export const routingHoldPrefix = (version: number) =>
	`Routing hold for revision ${version}.`;

/** The runner's words for a held plan: `paceHold` in scheduler-pacing.ts. */
const HELD_PLAN =
	/([\w./-]+) is (?:at its weekly allowance floor|over its weekly pace line), so Work waits for [^.]*?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z)/g;

/** Reads a runner's hold note. Null when it names no plan that still waits. */
export function readWorkUsageHold(
	note: string,
	now: string,
): WorkUsageHold | null {
	const held = [...note.matchAll(HELD_PLAN)].map(([, plan, until]) => ({
		// "host/provider" names the app a person chose, then the plan it uses.
		agent: workExecutorLabel(plan!.split("/")[0] as WorkExecutor),
		until: Date.parse(until!),
	}));
	if (!held.length) return null;
	const retryAt = Math.min(...held.map(({ until }) => until));
	if (!(retryAt > Date.parse(now))) return null;
	const agents = [...new Set(held.map(({ agent }) => agent))];
	return {
		explanation: `${agents.join(" and ")} ${agents.length === 1 ? "has" : "have"} used the weekly allowance planned up to now, so this task waits.`,
		retryAt: new Date(retryAt).toISOString(),
	};
}
