import { useQuery } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useState } from "react";
import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import type { WorkAttemptSchema } from "@tedix/api-contract/schemas/work-attempts";
import { RoutingScoreSchema } from "@tedix/api-contract/schemas/routing-mode";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { z } from "zod";
import { osSupervisorStream } from "@/lib/api";
import { formatNumber, formatPercent } from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export type HostAgentEvent = {
	id: string;
	at: string;
	label: string;
	description: string;
	workItemId?: string;
};

export function groupRecentEvents(events: HostAgentEvent[]) {
	const groups: {
		event: HostAgentEvent;
		oldestAt: string;
		count: number;
		workItemIds: Set<string>;
	}[] = [];
	for (const event of events) {
		const previous = groups.at(-1);
		if (
			previous?.event.label === event.label &&
			previous.event.description === event.description
		) {
			previous.oldestAt = event.at;
			previous.count++;
			if (event.workItemId) previous.workItemIds.add(event.workItemId);
		} else {
			groups.push({
				event,
				oldestAt: event.at,
				count: 1,
				workItemIds: new Set(event.workItemId ? [event.workItemId] : []),
			});
		}
	}
	return groups;
}

export function memory(bytes: number | undefined) {
	return bytes === undefined
		? null
		: `${formatNumber(bytes / 1024 ** 3, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} GiB`;
}

export function resetsIn(iso: string, now: number) {
	const ahead = Math.max(0, Date.parse(iso) - now);
	if (ahead < HOUR_MS)
		return `in ${formatNumber(Math.max(1, Math.round(ahead / MINUTE_MS)))} min`;
	if (ahead < DAY_MS)
		return `in ${formatNumber(Math.round(ahead / HOUR_MS))} h`;
	return `in ${formatNumber(Math.round(ahead / DAY_MS))} d`;
}

export function useHostAgentUpdates(refresh: () => Promise<unknown>) {
	const [state, setState] = useState<"connecting" | "live" | "reconnecting">(
		"connecting",
	);
	const refreshQueries = useEffectEvent(refresh);
	useEffect(() => {
		const stop = new AbortController();
		let refreshPending = false;
		let refreshTimer: ReturnType<typeof setTimeout> | undefined;
		let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
		let refreshing = false;
		function scheduleRefresh() {
			refreshPending = true;
			if (refreshTimer || refreshing || stop.signal.aborted) return;
			refreshTimer = setTimeout(async () => {
				refreshTimer = undefined;
				refreshPending = false;
				refreshing = true;
				try {
					await refreshQueries();
				} finally {
					refreshing = false;
					if (refreshPending) scheduleRefresh();
				}
			}, 600);
		}
		void (async () => {
			let retry = 1_000;
			while (!stop.signal.aborted) {
				try {
					const stream = await osSupervisorStream(undefined, {
						signal: AbortSignal.any([
							stop.signal,
							AbortSignal.timeout(140_000),
						]),
					});
					for await (const event of stream) {
						if (stop.signal.aborted) break;
						retry = 1_000;
						setState("live");
						if (event !== "heartbeat") scheduleRefresh();
					}
				} catch {
					// The last fetched data remains visible while reconnecting.
				}
				if (stop.signal.aborted) break;
				setState("reconnecting");
				await new Promise<void>((resolve) => {
					const wake = () => {
						stop.signal.removeEventListener("abort", wake);
						resolve();
					};
					reconnectTimer = setTimeout(wake, retry);
					stop.signal.addEventListener("abort", wake, { once: true });
				});
				retry = Math.min(20_000, retry * 2);
			}
		})();
		return () => {
			stop.abort();
			clearTimeout(refreshTimer);
			clearTimeout(reconnectTimer);
		};
	}, []);
	return state;
}

export function attemptPlacement(attempt: z.infer<typeof WorkAttemptSchema>) {
	const routing = isRecord(attempt.metadata.routing)
		? attempt.metadata.routing
		: {};
	const choice = isRecord(routing.clef) ? routing.clef : {};
	const answer = isRecord(choice.modelRecommendation)
		? choice.modelRecommendation
		: choice;
	const executor =
		typeof routing.executor === "string" ? routing.executor : null;
	const provider =
		typeof routing.modelProvider === "string" ? routing.modelProvider : null;
	const model =
		typeof routing.model === "string" && routing.model
			? routing.model
			: typeof routing.configuredModel === "string"
				? routing.configuredModel
				: null;
	const pick =
		isRecord(choice.selected) &&
		choice.selected.executor === executor &&
		choice.selected.model === routing.configuredModel
			? choice.selected
			: null;
	const decider = routing.decider ?? pick?.decider;
	const score = RoutingScoreSchema.safeParse(answer.scoring).data;
	const measured = score?.choices.find(
		(candidate) => candidate.key === score.chosen && candidate.measured,
	);
	const confidence = answer.selectionConfidence ?? answer.confidence;
	const estimate =
		pick && measured
			? `${formatPercent(measured.expectedSuccess, 0)} estimated success`
			: pick &&
				  typeof confidence === "number" &&
				  confidence >= 0 &&
				  confidence <= 1
				? `${formatPercent(confidence, 0)} confidence`
				: null;
	return {
		executor,
		provider,
		model,
		decider: decider === "Clef" || decider === "Jev" ? decider : null,
		estimate,
		machine:
			typeof attempt.metadata.machineName === "string"
				? attempt.metadata.machineName
				: null,
		reporterId:
			typeof attempt.metadata.machineReporterId === "string"
				? attempt.metadata.machineReporterId
				: null,
	};
}

export function useNewestStep(workItemId: string, attemptId: string) {
	return useQuery({
		...osQuery.workItems.listAttemptSteps.queryOptions({
			input: { id: workItemId, attemptId, mode: "snapshot", limit: 1 },
		}),
		select: (run) => run.steps.at(-1) ?? null,
		refetchInterval: 15_000,
	});
}

export function reporting(reports: DispatcherHealthReport[], now: number) {
	return reports.filter(
		(report) =>
			!report.stale &&
			now - Date.parse(report.reportedAt) <= report.staleAfterSeconds * 1000,
	);
}
