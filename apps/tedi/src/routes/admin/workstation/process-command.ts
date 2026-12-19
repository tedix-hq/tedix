import { withWorkstationCommitProvenance } from "./commit-provenance";
import {
	workstationOperationLockedInvocation,
	workstationSessionLockedInvocation,
} from "./locks";
import { jobPaths, shellSingleQuote } from "./shared";
import type { WorkstationProcessContext } from "./types";

export function buildJobCommand(
	processId: string,
	command: string,
	cwd: string,
	context: WorkstationProcessContext,
	timeoutMs: number | null,
	lockSession = true,
	executionCommand = command,
) {
	const paths = jobPaths(processId);
	const attributed = withWorkstationCommitProvenance(executionCommand, context);
	const invocation = `bash -lc ${shellSingleQuote(attributed)}`;
	const operation = context.operationLock
		? `(\n${workstationOperationLockedInvocation(context.operationLock, invocation)}\n)`
		: invocation;
	const session =
		lockSession && context.sessionId
			? `(\n${workstationSessionLockedInvocation(context.sessionId, operation)}\n)`
			: operation;
	// Native supervision owns the root exit and descendant drain. The only files
	// retained here spool full artifacts beyond the SDK's bounded replay window.
	const checkoutGuard = context.admittedCheckoutSha
		? `test "$(git rev-parse HEAD)" = ${shellSingleQuote(context.admittedCheckoutSha)} || { echo 'checkout changed after admission' >&2; exit 75; }; `
		: "";
	const commandBody = `cd -- ${shellSingleQuote(cwd)} && ${checkoutGuard}${session}`;
	const script = [
		`mkdir -p ${shellSingleQuote(paths.logDir)}`,
		`exec > >(tee ${shellSingleQuote(paths.stdoutPath)}) 2> >(tee ${shellSingleQuote(paths.stderrPath)} >&2)`,
		`exec bash -lc ${shellSingleQuote(commandBody)}`,
	].join("\n");
	return {
		paths,
		metadata: { command, cwd, context, timeoutMs },
		wrappedCommand: script,
	};
}
