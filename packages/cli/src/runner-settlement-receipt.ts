import { existsSync } from "node:fs";
import { laneCommitChanges } from "./lane-git";
import { laneDeferralAt } from "./lane-receipt-schema";
import {
	boundedTelemetryTools,
	type Receipt,
	receiptCostMicros,
} from "./lane-receipts";
import { recordRouteResult } from "./lane-route-health";
import type { SettlementHost } from "./runner-settlement-host";

export function recordSettlementRoute(host: SettlementHost, receipt: Receipt) {
	const now = Date.now();
	receipt.routeHealthAt ??= now;
	try {
		recordRouteResult(host.directory, receipt, now);
	} catch (error) {
		host.log("route-health-write-failed", receipt.itemId, String(error));
	}
}

export function settlementFailureClass(receipt: Receipt) {
	if (receipt.outcome === "expired") return "environment";
	if (receipt.outcome !== "failed") return undefined;
	return receipt.routing?.capacityRefused || receipt.failure?.source !== "agent"
		? "environment"
		: "task";
}

export async function settlementCommitChanges(
	receipt: Receipt,
	fallbackRepo: string | undefined,
) {
	const statsRepo =
		receipt.repo && existsSync(receipt.repo)
			? receipt.repo
			: (receipt.sourceRepo ?? fallbackRepo);
	return statsRepo
		? await laneCommitChanges(statsRepo, receipt.commits ?? [])
		: null;
}

export function settlementMetadata(
	receipt: Receipt,
	failureClass: ReturnType<typeof settlementFailureClass>,
	runnerChanges: Awaited<ReturnType<typeof settlementCommitChanges>>,
) {
	const runnerCostMicros = receiptCostMicros(receipt);
	return {
		dispatchVersion: receipt.version,
		...(failureClass ? { failureClass } : {}),
		...(receipt.failure
			? {
					failureCategory: receipt.failure.category,
					failureStep: receipt.failure.step,
					failureSource: receipt.failure.source,
					...(receipt.failure.detail
						? { failureDetail: receipt.failure.detail }
						: {}),
				}
			: {}),
		routing: receipt.routing ?? null,
		session: receipt.session,
		usage: receipt.telemetry?.usage ?? receipt.runnerSample?.usage ?? null,
		...(receipt.pricing ? { runnerCostBasis: receipt.pricing.basis } : {}),
		...(receipt.planUsageAtStart
			? { runnerPlanUsageAtStart: receipt.planUsageAtStart }
			: {}),
		...(receipt.subscriptionUsage
			? { runnerSubscription: receipt.subscriptionUsage }
			: {}),
		...(runnerCostMicros === undefined ? {} : { runnerCostMicros }),
		runnerTelemetry: receipt.telemetry
			? {
					...receipt.telemetry,
					brief: "",
					finalMessage: "",
					corrections: [],
					tools: boundedTelemetryTools(receipt.telemetry.tools),
					shas: [],
					workItems: [],
				}
			: null,
		runnerChanges,
		// No spawned child means the run ended before the agent
		// turn; the marker keeps it out of the execution hold.
		...(["failed", "expired", "cancelled"].includes(receipt.outcome ?? "") &&
		receipt.pid === undefined &&
		// A paused run had its turn; pausing removed the process id.
		!receipt.paused
			? { agentTurnStarted: false }
			: {}),
		...(receipt.laneResult ? { laneResult: receipt.laneResult } : {}),
		...(receipt.approvalWait ? { approvalWait: receipt.approvalWait } : {}),
		...(receipt.recoveredCommits?.length
			? { recoveredCommits: receipt.recoveredCommits }
			: {}),
	};
}

export function updateSettledReceiptPhase(receipt: Receipt) {
	receipt.phase =
		receipt.outcome !== "landed_unverified" &&
		(["failed", "expired"].includes(receipt.outcome ?? "") ||
			(receipt.outcome === "cancelled" &&
				!receipt.laneResult &&
				!receipt.held) ||
			receipt.laneResult?.outcome === "deferred" ||
			receipt.laneResult?.outcome === "blocked")
			? "deferred"
			: "settled";
	if (receipt.laneResult?.outcome === "deferred")
		receipt.recheckAt = receipt.approvalWait
			? Date.now() + 60_000
			: laneDeferralAt(receipt.laneResult);
	else delete receipt.recheckAt;
}
