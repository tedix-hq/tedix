import { hostname } from "node:os";
import { computer } from "./computer";
import { readWorkspaceCredentials } from "./credential-store";
import { resolveCliSelectors } from "./organization-target";
import { acquireCredentialLock, awaitingLateReply } from "./credential-lock";
import { storedLoginHealth } from "./stored-login-health";
import {
	loginRecoveryKey,
	readLoginRecovery,
	saveLoginRecovery,
} from "./login-recovery";
import { recordDispatcherIdentityApprovals } from "./dispatcher-health-record";
import type { WorkRunner } from "./work-runner";

type LoginHost = Pick<
	WorkRunner,
	| "call"
	| "deps"
	| "directory"
	| "identityApprovals"
	| "identityRecheckAt"
	| "log"
	| "options"
	| "scanReceipts"
>;

export async function holdForLogin(runner: LoginHost): Promise<boolean> {
	const at = runner.options.scope.indexOf("--workspace");
	const { workspace } = resolveCliSelectors(
		{ workspace: at < 0 ? undefined : runner.options.scope[at + 1] },
		{ fallbackWorkspace: "" },
	);
	if (!workspace) return false;
	const credential = readWorkspaceCredentials(workspace);
	const { signInReason } = storedLoginHealth(credential);
	if (!credential || !signInReason) return false;
	const status =
		signInReason === "renewal-uncertain"
			? await runner.deps.confirmLogin(workspace, credential)
			: "rejected";
	const held = status !== "usable";
	// A late reply can still restore this login; ask the owner only once it can't.
	if (awaitingLateReply(workspace)) return held;
	const key = loginRecoveryKey(workspace, credential);
	const latest = readWorkspaceCredentials(workspace);
	if (!latest || loginRecoveryKey(workspace, latest) !== key) return held;
	const lock = await acquireCredentialLock(`login-recovery:${key}`);
	if (!lock) return held;
	try {
		const state = readLoginRecovery(key) ?? { status, checkedAt: Date.now() };
		if (state.decision?.requestId) return held;
		if (Date.now() < (state.notifyAfter ?? 0)) return held;
		state.notifyAfter = Date.now() + 60_000;
		saveLoginRecovery(key, state);
		if (!state.decision) {
			const { receipts } = runner.scanReceipts();
			const reporter =
				receipts.find(
					(row) =>
						row.session &&
						row.executorKey &&
						row.attemptId &&
						row.phase === "running",
				) ??
				receipts.find((row) => row.session && row.executorKey && row.attemptId);
			if (!reporter?.session || !reporter.executorKey) {
				runner.log(
					"login-blocked",
					undefined,
					`Run tedix login --workspace ${workspace}; no admitted reporting session is available for a Decision`,
				);
				return held;
			}
			// Keep the same creator/session and content after an uncertain response:
			// the existing Interaction deduplication then returns the same Decision.
			state.decision = {
				session: reporter.session,
				executorKey: reporter.executorKey,
				workItemId: reporter.itemId,
			};
			saveLoginRecovery(key, state);
		}
		const decision = state.decision;
		const request = await runner.call<{ id: string }>(
			[
				"work",
				"interaction-create",
				"--input",
				JSON.stringify({
					workItemId: decision.workItemId,
					kind: "input",
					subject: `Sign in again on ${hostname()}`,
					prompt: `Terminal fallback on ${hostname()}: tedix login --workspace ${workspace}`,
					reason:
						"Only you can complete sign-in and consent to keep this machine connected.",
					notificationReason: "failure",
					requestedFrom: { type: "user", id: credential.loginId },
					metadata: {
						source: "stored-login-renewal",
						cardContent: `Open the Tedix app on that ${computer} and sign in again to keep tasks running.`,
						renewalKey: key,
						workspace,
						machine: hostname(),
					},
				}),
			],
			decision.session,
			decision.executorKey,
		);
		if (typeof request.id !== "string")
			throw new Error("Login Decision returned no request id");
		decision.requestId = request.id;
		saveLoginRecovery(key, state);
		runner.log(
			"login-blocked",
			decision.workItemId,
			`Sign-in Decision ${request.id}; renewal blocked until the login changes`,
		);
	} finally {
		lock.release();
	}
	return held;
}

export async function resumeIdentityApprovals(runner: LoginHost) {
	const executors = Object.keys(runner.identityApprovals);
	if (!executors.length || Date.now() < runner.identityRecheckAt) return;
	runner.identityRecheckAt = Date.now() + 60_000;
	for (const executor of executors) {
		try {
			await runner.call(["agent", "enroll", "--agent-harness", executor]);
		} catch {
			// The existing request or owner enrollment still has to resolve.
			continue;
		}
		delete runner.identityApprovals[executor];
		recordDispatcherIdentityApprovals(
			runner.directory,
			runner.identityApprovals,
		);
		runner.log("runner-identity-ready", undefined, executor);
	}
}
