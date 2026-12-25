/**
 * D1 size alert. Every retention tick (15 minutes) measures the logs database,
 * when bound, and pages the ops channel at 6 GB. That is the rotation trigger:
 * ops creates the next logs database and rebinds before this one reaches its
 * 10 GB cap.
 *
 * The size comes from D1's own `meta.size_after` on a trivial statement
 * (`@tedix/db/queries/d1-size/size-probe`); no table is scanned. Paging follows
 * the ops-alert-state pattern: one row per condition, a page on NEW and on
 * RESOLVED, silence while an open condition
 * is unchanged, and a re-page only when the size crosses the next 0.25 GB.
 */

import type { DbClient } from "@tedix/db/client";
import {
	getAlertState,
	markAlertsResolved,
	recordAlertState,
} from "@tedix/db/queries/ops-alert-state";
import { type SendOpsAlertResult, sendOpsAlert } from "./ops-alert-egress";

const GB = 1_000_000_000;
const LOGS_D1_ALERT_BYTES = 6 * GB;

const LOGS_D1_CONDITION_KEY = "d1-size:logs";

/** The egress needs the email binding plus the two alert vars. */
export type D1SizeAlertEnv = Partial<Pick<CloudflareEnv, "EMAIL">> &
	Pick<CloudflareEnv, "HEALTH_ALERT_EMAIL" | "HEALTH_ALERT_WEBHOOK">;

function describeLogsD1Size(bytes: number): string {
	return `Logs D1 is ${(bytes / GB).toFixed(2)} GB (rotation trigger ${LOGS_D1_ALERT_BYTES / GB} GB, hard cap 10 GB). Create the next logs database and rebind LOGS_DB.`;
}

type D1SizeAlertLifecycle =
	| "new"
	| "escalated"
	| "ongoing"
	| "resolved"
	| "unchanged";

export interface D1SizeAlertOutcome {
	lifecycle: D1SizeAlertLifecycle;
	/** Which channels delivered the page; null when no page was due. */
	delivery: SendOpsAlertResult | null;
}

/**
 * Reconcile the logs database's size against its alert state. Returns what happened,
 * including which channels delivered a page, so the cron receipt can prove
 * delivery. A probe that returned no size leaves the state untouched.
 */
export async function reconcileD1SizeAlert(
	db: DbClient,
	env: D1SizeAlertEnv,
	bytes: number | null,
	nowIso: string,
): Promise<D1SizeAlertOutcome> {
	if (bytes === null) return { lifecycle: "unchanged", delivery: null };
	const key = LOGS_D1_CONDITION_KEY;
	const previous = await getAlertState(db, key);
	const firing = bytes >= LOGS_D1_ALERT_BYTES;
	if (!firing) {
		if (previous?.status !== "open")
			return { lifecycle: "unchanged", delivery: null };
		await markAlertsResolved(db, [key], nowIso);
		const delivery = await sendOpsAlert(env, {
			subject: "[Tedix Health] resolved · Logs D1 size",
			text: `RESOLVED: ${describeLogsD1Size(bytes)}`,
			emailRecipients: env.HEALTH_ALERT_EMAIL,
			webhookUrl: env.HEALTH_ALERT_WEBHOOK,
			meta: { conditionKey: key, lifecycle: "resolved", bytes },
		});
		return { lifecycle: "resolved", delivery };
	}
	// Re-page only when the size crosses the next quarter gigabyte.
	const bucket = String(Math.floor(bytes / (GB / 4)));
	const isNew = previous?.status !== "open";
	const escalated = !isNew && bucket > previous.metricBucket;
	const detail = describeLogsD1Size(bytes);
	await recordAlertState(db, {
		conditionKey: key,
		severity: "P1",
		metricBucket: bucket,
		detail,
		status: "open",
		firstSeenAt: isNew ? nowIso : previous.firstSeenAt,
		lastSeenAt: nowIso,
		lastNotifiedAt: isNew || escalated ? nowIso : previous.lastNotifiedAt,
		notifyCount: isNew ? 1 : previous.notifyCount + (escalated ? 1 : 0),
	});
	const lifecycle = isNew ? "new" : escalated ? "escalated" : "ongoing";
	let delivery: SendOpsAlertResult | null = null;
	if (lifecycle !== "ongoing") {
		delivery = await sendOpsAlert(env, {
			subject: "[Tedix Health] P1 · Logs D1 is near its size cap",
			text: `${lifecycle.toUpperCase()}: ${detail}`,
			emailRecipients: env.HEALTH_ALERT_EMAIL,
			webhookUrl: env.HEALTH_ALERT_WEBHOOK,
			meta: { conditionKey: key, lifecycle, bytes },
		});
	}
	console.warn(
		JSON.stringify({
			signal: "platform.health.finding",
			conditionKey: key,
			lifecycle,
			bytes,
			asOf: nowIso,
		}),
	);
	return { lifecycle, delivery };
}
