import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";
import { dispatchShadowOrganizations } from "@tedix/db/queries/durable-sqlite/organization-dispatch-shadow-rpc";
import type { PlatformCronExecutionSummary } from "@tedix/db/queries/platform-cron-executions/types";
import {
	PLATFORM_CRON_DEFINITIONS,
	type PlatformCronId,
} from "./platform-cron-definitions";

type PlatformCronFreshnessState =
	| "healthy"
	| "running"
	| "failed"
	| "stale"
	| "missing"
	| "disabled";

// `?to=/:account/` lets the dashboard pick the viewer's account, so the
// published source names no account id.
const CLOUDFLARE_API_OBSERVABILITY_URL =
	"https://dash.cloudflare.com/?to=/:account/workers/services/view/tedix-api/production/metrics";

function ageSeconds(at: string | null, nowMs: number): number | null {
	const ms = at ? Date.parse(at) : Number.NaN;
	return Number.isNaN(ms) ? null : Math.max(0, Math.round((nowMs - ms) / 1000));
}

export function buildPlatformCronHealth(input: {
	env: CloudflareEnv;
	summaries: PlatformCronExecutionSummary[];
	replayCheckpoints?: Partial<Record<PlatformCronId, string | null>>;
	dispatcher?: {
		lastAdmissionAt: string | null;
		lastTrackerActionAt: string | null;
	};
	now?: Date;
}) {
	const now = input.now ?? new Date();
	const nowMs = now.getTime();
	const byId = new Map(
		input.summaries.map((summary) => [summary.scheduleId, summary]),
	);
	const fleetEnabled =
		String(input.env.TEDIX_FLEET_AUTHORITY_MODE) !== "disabled";

	const schedules = PLATFORM_CRON_DEFINITIONS.map((definition) => {
		const summary = byId.get(definition.id) ?? null;
		const optOutReason =
			definition.id === "tedi-memory-reflection" &&
			!input.env.TEDI_SERVICE &&
			!fleetEnabled
				? "Memory reflection needs the tedi runtime or fleet authority"
				: !fleetEnabled && definition.requiresFleet
					? "Fleet authority is intentionally disabled"
					: definition.requiresBinding && !input.env[definition.requiresBinding]
						? `${definition.requiresBinding} is not configured`
						: definition.id === "work-dispatch-shadow" &&
							  dispatchShadowOrganizations(input.env).length === 0
							? "The dispatch shadow has no configured tenant cohort"
							: null;
		const enabled = optOutReason === null;
		const graceMinutes = Math.max(
			5,
			Math.ceil(definition.intervalMinutes * 1.5),
		);
		const latestAgeMinutes = summary
			? Math.max(
					0,
					(nowMs - new Date(summary.latestScheduledAt).getTime()) / 60_000,
				)
			: null;
		let state: PlatformCronFreshnessState;
		if (!enabled) state = "disabled";
		else if (!summary) state = "missing";
		else if (summary.latestStatus === "failure") state = "failed";
		else if (latestAgeMinutes !== null && latestAgeMinutes > graceMinutes)
			state = "stale";
		else if (summary.latestStatus === "running") state = "running";
		else state = "healthy";

		return {
			id: definition.id,
			cron: definition.cron,
			enabled,
			optOutReason,
			state,
			attention: enabled && ["failed", "stale", "missing"].includes(state),
			nextExpectedAt: enabled
				? nextSkillScheduleFireAt(definition.cron, now)
				: null,
			freshnessGraceMinutes: graceMinutes,
			replayCheckpointAt: input.replayCheckpoints?.[definition.id] ?? null,
			latest: summary
				? {
						id: summary.latestId,
						status: summary.latestStatus,
						scheduledAt: summary.latestScheduledAt,
						startedAt: summary.latestStartedAt,
						finishedAt: summary.latestFinishedAt,
						durationMs: summary.latestDurationMs,
						affectedRowCounts: summary.latestAffectedRowCounts,
						error: summary.latestError,
					}
				: null,
			lastSuccessAt: summary?.lastSuccessAt ?? null,
			lastFailureAt: summary?.lastFailureAt ?? null,
			countsLast24h: summary?.countsLast24h ?? {
				running: 0,
				success: 0,
				failure: 0,
			},
			evidenceUrl: CLOUDFLARE_API_OBSERVABILITY_URL,
		};
	});
	return {
		generatedAt: now.toISOString(),
		attentionCount: schedules.filter((schedule) => schedule.attention).length,
		schedules,
		...(input.dispatcher
			? {
					dispatcher: {
						...input.dispatcher,
						admissionAgeSeconds: ageSeconds(
							input.dispatcher.lastAdmissionAt,
							nowMs,
						),
						trackerAgeSeconds: ageSeconds(
							input.dispatcher.lastTrackerActionAt,
							nowMs,
						),
					},
				}
			: {}),
	};
}
