import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { cronPacingKey, type CronPacingState } from "./cron-pacing";
import type { CronFirePayload } from "./cron-schedule";
import { buildWorkflowInstanceId } from "./ledger-turn-identity";
import type { CronFireOutcome, RuntimeCronHost } from "./runtime-cron";

/** Name of the daily skill-development cognitive cycle (policy-pack template). */
export const SKILL_DEVELOPMENT_CRON_NAME = "skill-development";

/**
 * Whether a cron fire should also run the deterministic trajectory miner —
 * the WS2 consolidation operator that mines recurring successful tool-call
 * routines from evidence-linked episodes into Skill Workshop draft proposals
 * (`skills.mineCandidates` via the platform client). Keyed on the
 * skill-development template name: the miner is the mechanical companion to
 * that cycle's LLM turn (PMAx — computation separated from interpretation),
 * so it rides the same fire and the same flywheel-health execution stamp.
 */
export function shouldRunTrajectoryMining(
	payload: Pick<CronFirePayload, "name">,
): boolean {
	return (payload?.name ?? "").trim() === SKILL_DEVELOPMENT_CRON_NAME;
}

/** An open run older than this no longer holds back the next fire. */
export const CRON_OPEN_RUN_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * The still-open run of an earlier fire of the same schedule, if any. A run
 * is open while its workflow dispatch record (`wfctx:`) exists; the record is
 * removed when the run ends. `ownInstanceId` is this fire's own instance, so
 * a re-fired alarm does not block itself.
 */
export async function openCronRun(
	storage: Pick<DurableObjectStorage, "list">,
	scheduleId: string,
	ownInstanceId: string,
	nowMs: number,
): Promise<{ workflowInstanceId: string; openForMs: number } | null> {
	const prefix = `wfctx:${buildWorkflowInstanceId(`cron:${scheduleId}:0`).slice(0, -1)}`;
	const records = await storage.list<{ admittedAt?: number }>({ prefix });
	for (const [key, record] of records) {
		const workflowInstanceId = key.slice("wfctx:".length);
		if (workflowInstanceId === ownInstanceId) continue;
		// Only this schedule's fires: the rest of the id is the fire time.
		if (!/^\d+$/.test(key.slice(prefix.length))) continue;
		const openForMs = nowMs - (record?.admittedAt ?? nowMs);
		if (openForMs <= CRON_OPEN_RUN_MAX_AGE_MS)
			return { workflowInstanceId, openForMs };
	}
	return null;
}

export async function holdCronFire(
	host: RuntimeCronHost,
	name: string | undefined,
	reason: string,
): Promise<CronFireOutcome> {
	const deferred = { reason, at: Date.now() };
	if (name) {
		try {
			await host.ctx.storage.transaction(async (tx) => {
				const key = cronPacingKey(name);
				const state = (await tx.get<CronPacingState>(key)) ?? {};
				await tx.put(key, { ...state, deferred });
			});
		} catch (error) {
			console.warn("[isolate.cron] unable to persist pacing hold", {
				reason,
				exception: exceptionTopology(error),
			});
		}
	}
	return { status: "held", reason };
}

/**
 * Fail-soft write of a cron execution stamp to the durable
 * `tedi_cron_executions` ledger (via apps/api). The ledger is evidence, not
 * control flow: a failed stamp is logged and the fire proceeds.
 */
export async function stampCronExecution(
	host: RuntimeCronHost,
	stamp: {
		phase: "started" | "finished";
		fireKey: string;
		cronName: string;
		runId?: string;
		startedAt: string;
		finishedAt?: string;
		status?: "success" | "failure";
		transitions?: Record<string, unknown>;
		error?: string;
	},
): Promise<void> {
	try {
		const platform = await host.getPlatformClient();
		if (!platform) {
			console.warn(
				`[isolate.cron] no platform client; execution stamp skipped name=${stamp.cronName} phase=${stamp.phase}`,
			);
			return;
		}
		await platform.recordCronExecution(stamp);
	} catch (err) {
		console.warn(
			`[isolate.cron] execution stamp failed name=${stamp.cronName} phase=${stamp.phase}`,
			{ exception: exceptionTopology(err) },
		);
	}
}
