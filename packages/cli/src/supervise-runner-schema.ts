import { MachineFolderNameSchema } from "@tedix/api-contract/schemas/machine-tool-inputs";
import { runnerExecutorSchema } from "@tedix/api-contract/schemas/runner-policy";
import { tediSlugSchema } from "@tedix/api-contract/schemas/runner-routing";
import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { agentTraits } from "./agent-traits";

const text = z.string().trim().min(1);
const runnerKeyPattern = /^[0-9a-f]{16}$/;
export const runnerSchema = z.object({
	key: z.string().regex(runnerKeyPattern).optional(),
	workspace: text,
	organization: text,
	executor: runnerExecutorSchema,
	tedi: tediSlugSchema.optional(),
	rules: text.optional(),
	repo: text.refine(isAbsolute, "repo must be an absolute path"),
	project: text.optional(),
	routingConfig: text.optional(),
	idleTakeoverMinutes: z.number().int().min(1).max(1440).optional(),
	checkoutCapGb: z
		.number()
		.positive()
		.max(1024 * 1024)
		.optional(),
	coordinated: z.boolean().default(false),
	acceptProposed: z.boolean().default(false),
	enabled: z.boolean().default(true),
	/** Keep this enrolled runner enabled on this machine even if the organization omits it. */
	runnerMenuOverride: z.boolean().optional(),
	/** The name a tedi uses for this machine; the host name when unset. */
	machineName: text.max(100).optional(),
	/**
	 * `allow` lets a tedi change files and run commands in its own workspace
	 * on this machine. Off when unset. Set only by editing this file.
	 */
	machineWriteMode: z.enum(["allow", "off"]).optional(),
	machineFolders: z
		.record(MachineFolderNameSchema, text.refine(isAbsolute))
		.optional(),
});
export type RunnerDuty = z.infer<typeof runnerSchema>;

function laneScope(
	runner: Pick<RunnerDuty, "executor"> &
		Partial<Pick<RunnerDuty, "project" | "repo">>,
) {
	const traits = agentTraits(runner.executor);
	if (traits.dispatcherPerProject && runner.project)
		return `${runner.executor}:${runner.project}`;
	if (runner.executor === "any-local" && (runner.project ?? runner.repo))
		return `${runner.executor}:${runner.project ?? "-"}:${runner.repo ?? "-"}`;
	return runner.executor;
}

function laneHash(input: string) {
	return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

export function derivedRunnerKey(
	runner: Pick<RunnerDuty, "workspace" | "organization" | "executor"> &
		Partial<Pick<RunnerDuty, "project" | "repo">>,
) {
	return laneHash(
		`${runner.organization}:${runner.workspace}:${laneScope(runner)}`,
	);
}

/**
 * The dispatcher directory name: one lane per workspace, organization and
 * executor, or an explicit folder key saved on the duty. T3 runner duties use
 * one dispatcher per project. Scoped any-local duties carry both the project
 * and the repo in their key.
 */
export function runnerKey(
	runner: Pick<RunnerDuty, "workspace" | "organization" | "executor"> &
		Partial<Pick<RunnerDuty, "project" | "repo" | "key">>,
) {
	return runner.key ?? derivedRunnerKey(runner);
}

/** Names a runner in a log line: executor, key and, when known, pid. */
export function runnerTag(runner: RunnerDuty, pid?: number) {
	return `${runner.executor} ${runnerKey(runner)}${pid ? ` pid ${pid}` : ""}`;
}

/** Repository Work can use duties sharing the matching checkout. Otherwise a
 * project-specific duty takes precedence over organization-wide duties. */
export function runnersForWork(
	duties: RunnerDuty[],
	organization: string,
	projectId: string,
	workspace?: string,
	checkout?: string,
): RunnerDuty[] {
	const candidates = duties.filter(
		(duty) =>
			duty.enabled &&
			duty.organization === organization &&
			(!workspace || duty.workspace === workspace) &&
			(checkout
				? resolve(duty.repo) === resolve(checkout)
				: !duty.project || duty.project === projectId),
	);
	if (checkout) return candidates;
	const scoped = candidates.filter((duty) => duty.project === projectId);
	return scoped.length ? scoped : candidates;
}
