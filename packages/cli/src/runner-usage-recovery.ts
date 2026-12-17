import { ReconcileRunnerUsageInputSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import type { Receipt } from "./lane-receipts";
import { agentTraits } from "./agent-traits";
import { createLaneReporter } from "./lane-reporter";
import { readRetainedOpenCodeUsage } from "./opencode-agent-adapter";
import { hostedAgentAdapters } from "./t3";

export function rememberUsageTurn(
	receipt: Receipt,
	turn: { marker: string; runId?: string },
) {
	const turns = (receipt.usageTurns ??= []);
	const existing = turns.find((entry) => entry.marker === turn.marker);
	if (existing) existing.runId ??= turn.runId;
	else turns.push(turn);
}

export function canRecoverRunnerUsage(receipt: Receipt) {
	const executor = receipt.session?.split(":")[0];
	return (
		!!receipt.attemptId &&
		!!executor &&
		(hostedAgentAdapters.has(executor) ||
			(agentTraits(executor).providerFromModelPrefix && !!receipt.repo)) &&
		!!(receipt.usageTurns?.length || receipt.t3Turn || receipt.nativeAgentTurn)
	);
}

export async function recoverRunnerUsage(receipt: Receipt, scope: string[]) {
	const { attemptId, session, repo, acpSessionId, t3Turn, nativeAgentTurn } =
		receipt;
	if (!session || !canRecoverRunnerUsage(receipt)) return false;
	const split = session.indexOf(":");
	const hosted = hostedAgentAdapters.get(session.slice(0, split));
	const turns = receipt.usageTurns?.length
		? receipt.usageTurns
		: t3Turn
			? [t3Turn]
			: nativeAgentTurn
				? [nativeAgentTurn]
				: [];
	const samples = hosted
		? await (
				await hosted.load()
			).readRetainedUsage?.(session.slice(split + 1), turns)
		: repo
			? await readRetainedOpenCodeUsage(
					repo,
					acpSessionId ?? session.slice(split + 1),
					turns.map(({ marker }) => marker),
				)
			: undefined;
	if (!samples?.length) return false;
	const reporter = createLaneReporter("work.reconcile_runner_usage", {
		timeoutMs: 15_000,
	});
	try {
		await reporter.report(
			ReconcileRunnerUsageInputSchema.parse({
				workItemId: receipt.itemId,
				attemptId,
				externalSessionKey: session,
				usageSamples: samples,
			}),
			scope,
		);
		return true;
	} finally {
		await reporter.close();
	}
}
