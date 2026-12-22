import {
	RUNNER_AWAKE_SLOT_MS,
	RUNNER_HOUR_MS,
	RUNNER_MINUTE_MS,
	type ListRunnerThroughputResultSchema,
	type RunnerThroughputSnapshot,
} from "@tedix/api-contract/schemas/runner-throughput";
import {
	readRunnerThroughput,
	saveRunnerThroughput,
} from "@tedix/db/queries/runner-throughput";
import type { z } from "zod";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { listRoutingPicksSince } from "@tedix/db/queries/routing-mode/decisions";
import { reportRoutePicks } from "@tedix/api-contract/utils/route-picks";
import { requireOrgId } from "../org-scope";
import { withAuthorization } from "../orpc-authorization";
import { os } from "./dispatcher-health-os";

export const reportRunnerThroughput = os.reportRunnerThroughput
	.use(withAuthorization("tedis:update", "work:write"))
	.handler(async ({ context, input }) => {
		const organizationId = requireOrgId(context);
		const now = Date.now();
		if (
			input.hours.some(
				({ hour }) =>
					hour < now - 7 * 24 * RUNNER_HOUR_MS || hour > now + 5 * 60_000,
			)
		)
			throw baseErrorConstructors.BAD_REQUEST({
				message: "Throughput hours must be recent",
			});
		await saveRunnerThroughput(context.db, organizationId, input);
		return { recorded: true as const };
	});

type ThroughputHour = z.infer<
	typeof ListRunnerThroughputResultSchema
>["hours"][number];
const counterKeys = [
	"events",
	"outcomes",
	"workTypes",
	"skipReasons",
	"deferralReasons",
	"routes",
] as const;

function topRunnerReasons(counts: ThroughputHour["skipReasons"]) {
	return Object.fromEntries(
		Object.entries(counts)
			.sort(([a, first], [b, second]) => second - first || a.localeCompare(b))
			.slice(0, 5),
	);
}

function reportRunnerWindow(
	rows: { hour: Date; snapshot: Pick<RunnerThroughputSnapshot, "minutes"> }[],
	now: number,
	windowMinutes: number,
): NonNullable<z.infer<typeof ListRunnerThroughputResultSchema>["window"]> {
	const since =
		Math.floor((now - windowMinutes * RUNNER_MINUTE_MS) / RUNNER_MINUTE_MS) *
		RUNNER_MINUTE_MS;
	const events = { routed: 0, admitted: 0, settled: 0, "run-failed": 0 };
	const reasons = new Map<string, number>();
	let worktreeLockWaitMs = 0;
	let sourceLockWaitMs = 0;
	for (const { hour, snapshot } of rows)
		for (const [key, minute] of Object.entries(snapshot.minutes ?? {})) {
			const start = hour.getTime() + Number(key) * RUNNER_MINUTE_MS;
			if (start < since || start > now) continue;
			for (const [event, count] of Object.entries(minute.events))
				events[event as keyof typeof events] += count;
			for (const [reason, count] of Object.entries(minute.reasons))
				reasons.set(reason, (reasons.get(reason) ?? 0) + count);
			worktreeLockWaitMs = Math.max(
				worktreeLockWaitMs,
				minute.worktreeLockWaitMs ?? 0,
			);
			sourceLockWaitMs = Math.max(
				sourceLockWaitMs,
				minute.sourceLockWaitMs ?? 0,
			);
		}
	return {
		minutes: windowMinutes,
		since: new Date(since).toISOString(),
		until: new Date(now).toISOString(),
		events,
		topReasons: [...reasons]
			.sort(([a, first], [b, second]) => second - first || a.localeCompare(b))
			.slice(0, 5)
			.map(([reason, count]) => ({ reason, count })),
		maxWorktreeLockWaitSeconds: Math.round(worktreeLockWaitMs / 100) / 10,
		maxSourceLockWaitSeconds: Math.round(sourceLockWaitMs / 100) / 10,
	};
}

export const listRunnerThroughput = os.listRunnerThroughput
	.use(withAuthorization("tedis:read", "mcp:work.read"))
	.handler(async ({ context, input }) => {
		const organizationId = requireOrgId(context);
		const now = Date.now();
		const end = (Math.floor(now / RUNNER_HOUR_MS) + 1) * RUNNER_HOUR_MS;
		const hoursSince = end - input.hours * RUNNER_HOUR_MS;
		const windowSince = input.windowMinutes
			? Math.floor(
					(now - input.windowMinutes * RUNNER_MINUTE_MS) / RUNNER_HOUR_MS,
				) * RUNNER_HOUR_MS
			: hoursSince;
		const [allRows, picks] = await Promise.all([
			readRunnerThroughput(
				context.db,
				organizationId,
				input.machineName,
				new Date(Math.min(hoursSince, windowSince)),
				new Date(end),
			),
			listRoutingPicksSince(context.db, {
				organizationId,
				since: new Date(end - input.hours * RUNNER_HOUR_MS).toISOString(),
				limit: 5000,
			}),
		]);
		const rows = allRows.filter(({ hour }) => hour.getTime() >= hoursSince);
		const byHour = new Map<number, { mask: bigint; result: ThroughputHour }>();
		for (const { hour, snapshot } of rows) {
			const time = hour.getTime();
			let bucket = byHour.get(time);
			if (!bucket) {
				bucket = {
					mask: 0n,
					result: {
						hourStartedAt: hour.toISOString(),
						awakeSeconds: 0,
						events: {},
						outcomes: {},
						workTypes: {},
						skipReasons: {},
						deferralReasons: {},
						routes: {},
					},
				};
				byHour.set(time, bucket);
			}
			if (/^[0-9a-f]+$/i.test(snapshot.awakeMask)) {
				bucket.mask |= BigInt(`0x${snapshot.awakeMask}`);
			}
			for (const key of counterKeys) {
				const target: Record<string, number> = bucket.result[key];
				for (const [label, count] of Object.entries(snapshot[key]))
					target[label] = (target[label] ?? 0) + count;
			}
		}
		return {
			machineName: input.machineName,
			routePicks: reportRoutePicks(picks),
			...(input.windowMinutes
				? { window: reportRunnerWindow(allRows, now, input.windowMinutes) }
				: {}),
			hours: [...byHour.values()].map(({ result, mask }) => ({
				...result,
				skipReasons: topRunnerReasons(result.skipReasons),
				deferralReasons: topRunnerReasons(result.deferralReasons),
				awakeSeconds:
					(mask.toString(2).match(/1/g)?.length ?? 0) *
					(RUNNER_AWAKE_SLOT_MS / 1000),
			})),
		};
	});
