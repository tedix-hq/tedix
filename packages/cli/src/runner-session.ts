import { registerAttemptCheckout } from "./attempt-checkout";
import { agentTraits } from "./agent-traits";
import { machineAttemptWorkspace } from "@tedix/api-contract/schemas/machine-grants";
import type { configuredExecutor } from "@tedix/api-contract/schemas/runner-routing";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
	adoptMachineWorkspace,
	releaseMachineWorkspace,
} from "./lane-machine-workspace-lifecycle";
import { LocalExecutorPreflightError } from "./lane-routing";
import { selfCommand } from "./shared";
import { type Receipt } from "./lane-receipts";
import type { DispatchItem } from "./lane-dispatch-projection";
import { type RunnerDeps } from "./runner-deps";
import type { RunnerOffers } from "./runner-offers";
import { leaseWritesStopped } from "./runner-leases";
import { RunnerStoppingError } from "./runner-admission";

interface SessionTurn {
	receipt: Receipt;
	item: Pick<DispatchItem, "projectId" | "id">;
	selection: Pick<
		ReturnType<RunnerOffers["route"]>,
		"executor" | "options" | "effort" | "permission"
	>;
	thread: Awaited<ReturnType<RunnerDeps["thread"]>>;
	definition: ReturnType<typeof configuredExecutor>;
	nativeAgent: boolean;
	hosted: boolean;
	ownKey?: { harnessModel: string };
	scope: readonly string[];
	repo: string;
	machineName: string;
	run: { followUpTurns: number; launching?: string[] };
	ownerEnv: NodeJS.ProcessEnv;
	stopping: () => boolean;
	save: () => void;
	launch: (args: string[]) => ReturnType<RunnerDeps["launch"]>;
	/** When the Attempt's confirmed lease ends, in milliseconds; 0 once it is lost. */
	leaseExpiry: () => number;
	renewAttemptCredential: () => Promise<void>;
	onNativeReturn: () => void;
	tediStatus: RunnerOffers["tediStatus"];
	log: (event: string, id: string, reason: string) => void;
}

// Both the initial turn and every follow-up use the same lease and launch checks.
export async function runSessionTurn(turnBrief: string, input: SessionTurn) {
	const {
		receipt,
		item,
		selection,
		thread,
		definition,
		nativeAgent,
		hosted,
		ownKey,
		repo,
		machineName,
		run,
		renewAttemptCredential,
	} = input;
	const executor = selection.executor;
	const executorTraits = agentTraits(executor);
	const launchTurn = (turnBrief: string, command: string[]) => {
		if (leaseWritesStopped(receipt))
			throw new Error("Run has no active session or lease");
		if (receipt.firstTurnPending) {
			if (input.stopping()) throw new RunnerStoppingError();
			// A managed session clears this once its provider confirms the turn, so
			// a brief that never arrived is built in full again.
			if (!thread.openSession) {
				delete receipt.firstTurnPending;
				input.save();
			}
		}
		return input.launch([
			"run",
			...input.scope,
			"--executor",
			executor,
			...(item.projectId ? ["--project", item.projectId] : []),
			"--work-item",
			item.id,
			"--brief",
			turnBrief,
			...[
				"--model",
				ownKey
					? ownKey.harnessModel
					: executorTraits.providerPrefixedModel || hosted
						? `${thread.modelProvider}/${thread.model}`
						: thread.model,
			],
			...(executorTraits.supportsModelOptions && selection.options
				? ["--model-options", JSON.stringify(selection.options)]
				: []),
			...(selection.effort ? ["--reasoning", selection.effort] : []),
			...(receipt.pricing?.basis === "metered_rate"
				? ["--rate-scope", receipt.pricing.rateScope]
				: []),
			...(selection.permission
				? ["--permission", JSON.stringify(selection.permission)]
				: []),
			...(thread.thread.path ? ["--transcript", thread.thread.path] : []),
			"--",
			...command,
		]);
	};
	if (nativeAgent) {
		const result = await launchTurn(turnBrief, []);
		input.onNativeReturn();
		return result;
	}
	if (thread.openSession) return launchTurn(turnBrief, []);
	if (definition) {
		await renewAttemptCredential();
		return launchTurn(turnBrief, [
			...definition.command,
			...(definition.modelFlag ? [definition.modelFlag, thread.model] : []),
			...(definition.effortFlag &&
			selection.effort &&
			selection.effort !== "model-default"
				? [definition.effortFlag, selection.effort]
				: []),
		]);
	}
	if (!executorTraits.remoteTurn)
		return launchTurn(
			turnBrief,
			executorTraits.launch?.turnCommand(thread.thread.id) ?? [],
		);
	const status = input.tediStatus();
	if (!status.available) throw new LocalExecutorPreflightError(status.reason);
	const configDir =
		input.ownerEnv.TEDIX_CONFIG_DIR || join(homedir(), ".tedix");
	const [executable, prefix] = selfCommand();
	const priorTurn = receipt.tediTurn;
	const workspace = await adoptMachineWorkspace(
		configDir,
		repo,
		priorTurn?.followUpTurns === run.followUpTurns
			? priorTurn.workspace
			: machineAttemptWorkspace(receipt.attemptId!),
	);
	// The checkout stays the Attempt's own only while its lease is confirmed.
	const checkout = await realpath(repo);
	let written: number | undefined;
	const register = async () => {
		const expiresAt = leaseWritesStopped(receipt) ? 0 : input.leaseExpiry();
		if (
			expiresAt === written ||
			workspace !== machineAttemptWorkspace(receipt.attemptId!)
		)
			return;
		await registerAttemptCheckout(configDir, {
			attemptId: receipt.attemptId!,
			workItemId: item.id,
			session: receipt.session!,
			checkout,
			expiresAt,
		});
		written = expiresAt;
	};
	let registering = register();
	const keepRegistered = setInterval(() => {
		registering = registering.then(register).catch((error) => {
			input.log("attempt-checkout-register-failed", item.id, String(error));
		});
	}, 1_000);
	try {
		await registering;
		delete receipt.telemetry;
		receipt.tediTurn = {
			followUpTurns: run.followUpTurns,
			workspace,
			messageIds: run.launching,
		};
		input.save();
		return await launchTurn(turnBrief, [
			executable,
			...prefix,
			...input.scope,
			"lane",
			"tedi-turn",
			"--request-id",
			`${receipt.attemptId}:${basename(turnBrief)}`,
			"--tedi",
			thread.model,
			"--session",
			thread.thread.id,
			"--workspace",
			workspace,
			"--machine",
			machineName,
		]);
	} finally {
		clearInterval(keepRegistered);
		// A late write must not bring the registration back after the release.
		await registering.catch(() => {});
		await releaseMachineWorkspace(configDir, workspace).catch((error) =>
			input.log("machine-workspace-release-failed", item.id, String(error)),
		);
	}
}
