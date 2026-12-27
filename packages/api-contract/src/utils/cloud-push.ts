import type { ExecutionRequirement } from "../schemas/execution-requirement";

/**
 * The repository whose pushes need a verified runner with a live Work Attempt
 * (`scripts/dev/push-authorization.ts`). A tedi's cloud computer has neither,
 * so it cannot publish there. Other repositories keep their own Git access.
 */
const RUNNER_ONLY_REPOSITORY = "tedix-hq/tedix";

/** Extended regular expression over a Git remote URL, for Bash and JavaScript. */
export const RUNNER_ONLY_REMOTE_PATTERN = `(^|[/:])${RUNNER_ONLY_REPOSITORY}(\\.git)?/?$`;

export const CLOUD_PUSH_REASON = `The cloud computer cannot push to ${RUNNER_ONLY_REPOSITORY} because publishing requires a verified runner with an active Work Attempt.`;

export function runnerHandoffStep(workItemId = "<work-item-id>"): string {
	return `Hand the coding Work Item to a Mac runner using \`tedix -w connect work handoff ${workItemId} --host codex --launch\`.`;
}

export const CLOUD_PUSH_REFUSAL = `${CLOUD_PUSH_REASON} ${runnerHandoffStep()}`;

/**
 * Refuse a delegation only when it declares a push the cloud computer cannot
 * make. What the message says is never read: an undeclared push is refused at
 * the push itself, with its commit saved on the Work Item.
 */
export function declaredCloudPushRefusal(
	requirement: Pick<ExecutionRequirement, "requiredCapabilities"> | undefined,
	repositoryUrl: string | null | undefined,
): string | undefined {
	return requirement?.requiredCapabilities.includes("git_push") &&
		new RegExp(RUNNER_ONLY_REMOTE_PATTERN, "i").test(
			repositoryUrl?.trim() ?? "",
		)
		? CLOUD_PUSH_REFUSAL
		: undefined;
}
