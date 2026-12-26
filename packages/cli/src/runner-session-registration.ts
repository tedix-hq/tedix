import { recordDispatcherIdentityApprovals } from "./dispatcher-health-record";
import { BOOTSTRAP_AWAITING_APPROVAL } from "./external-agent-gateway";
import { CliReadError } from "./hooks/cli-json-read";
import { serialCalls } from "./lane-dispatch-calls";
import type { DispatcherCall } from "./lane-dispatch-gateway";
import type { Receipt } from "./lane-receipts";
import {
	executorName,
	type LocalExecutor,
	type RoutingPolicy,
} from "./lane-routing";
import type { RunnerDeps } from "./runner-deps";
import { RunnerIdentityApprovalError } from "./runner-identity-approval-error";
import type { RunnerLog } from "./runner-log";

type RegistrationHost = {
	call: DispatcherCall;
	directory: string;
	identityApproval: (executor: string) => string | undefined;
	identityApprovals: Record<string, string>;
	identityRecheckAt: number;
	log: RunnerLog["log"];
	readonly policy: RoutingPolicy;
	save: (path: string, receipt: Receipt) => void;
};

export function createSessionRegistration(host: RegistrationHost) {
	const queues = new Map<LocalExecutor, ReturnType<typeof serialCalls>>();

	return function registerSession(input: {
		executor: LocalExecutor;
		thread: Awaited<ReturnType<RunnerDeps["thread"]>>;
		receipt: Receipt;
		path: string;
		adopted?: Receipt;
		/** The version the adopted session was registered with. */
		admittedVersion?: string;
		resumed: boolean;
		previousSession?: string;
		heldThread?: string;
	}) {
		const {
			executor,
			thread,
			receipt,
			path,
			adopted,
			admittedVersion,
			resumed,
			previousSession,
			heldThread,
		} = input;
		const version = (adopted && admittedVersion) ?? thread.thread.cliVersion;
		let queue = queues.get(executor);
		if (!queue) {
			queue = serialCalls();
			queues.set(executor, queue);
		}
		return queue(async () => {
			const blocked = host.identityApproval(executor);
			if (blocked && !adopted) throw new RunnerIdentityApprovalError(blocked);
			receipt.session = adopted?.session ?? `${executor}:${thread.thread.id}`;
			if (!adopted)
				receipt.oneOffSession =
					!resumed || previousSession === heldThread
						? receipt.session
						: undefined;
			const sessionHarness = receipt.session.split(":", 1)[0]!;
			host.save(path, receipt);
			try {
				return await host.call<{ principalKey: string }>(
					[
						"agent",
						"start",
						"--agent-harness",
						sessionHarness,
						"--agent-harness-version",
						version,
						"--model-provider",
						thread.modelProvider,
						"--model-id",
						thread.model,
						"--model-version",
						`unpinned:${thread.model}@${sessionHarness}/${version}`,
					],
					receipt.session,
				);
			} catch (error) {
				if (
					adopted ||
					!(error instanceof CliReadError) ||
					!error.message.includes(BOOTSTRAP_AWAITING_APPROVAL)
				)
					throw error;
				const reason = `Approve runner identity for ${executorName(executor, host.policy)}`;
				host.identityApprovals[executor] = reason;
				host.identityRecheckAt = Date.now() + 60_000;
				recordDispatcherIdentityApprovals(
					host.directory,
					host.identityApprovals,
				);
				host.log("runner-identity-blocked", undefined, reason);
				throw new RunnerIdentityApprovalError(reason);
			}
		});
	};
}
