import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import type { CmsSandbox } from "../sandbox";
import { CmsUnknownProcessOutcomeError } from "./cms-restore-permit";
import { removeDeployAttemptWorkspace } from "./deploy-attempt-workspace";

/**
 * Remove the build attempt workspaces once their output is staged. Cleanup is
 * best effort; only an unknown native process outcome fails the step.
 */
export async function cleanupDeployBuildWorkspaces(input: {
	getExecutionSandbox: () => CmsSandbox;
	workspaces: string[];
	orgSlug: string;
	jobId: string;
}): Promise<{ cleaned: boolean }> {
	const { getExecutionSandbox, workspaces, orgSlug, jobId } = input;
	try {
		const sandbox = getExecutionSandbox();
		const paths = new Set(workspaces);
		const outcomes = await Promise.allSettled(
			[...paths].map((path) => removeDeployAttemptWorkspace(sandbox, path)),
		);
		const unknownOutcome = outcomes.find(
			(outcome): outcome is PromiseRejectedResult =>
				outcome.status === "rejected" &&
				outcome.reason instanceof CmsUnknownProcessOutcomeError,
		);
		if (unknownOutcome) throw unknownOutcome.reason;
		const cleaned = outcomes.every((outcome) => outcome.status === "fulfilled");
		if (!cleaned) {
			console.warn(
				`[deploy-workflow] attempt workspace cleanup deferred for ${orgSlug}/${jobId}`,
			);
		}
		return { cleaned };
	} catch (error) {
		if (error instanceof CmsUnknownProcessOutcomeError) throw error;
		console.warn(
			`[deploy-workflow] attempt workspace cleanup deferred for ${orgSlug}/${jobId}`,
			{ exception: exceptionTopology(error) },
		);
		return { cleaned: false };
	}
}
