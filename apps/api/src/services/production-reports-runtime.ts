import { isRecord } from "@tedix/api-contract/utils/is-record";
import { listTediRuntimeTargetsPage } from "@tedix/db/queries/retention-backlog-report";
import { agentAdminFetch } from "../rpc/routers/tedis/runtime-admin";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";

const TEDI_PAGE = 50;
const TEDI_CONCURRENCY = 5;
const TEDI_TIMEOUT_MS = 5_000;
const GUEST_TARGET_PREFIX = "workspace-reminder:";

export async function runLegacyGuestReminders(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const tedis = await listTediRuntimeTargetsPage(input.context.db, {
		afterId: input.cursor,
		limit: TEDI_PAGE,
	});
	const counts = {
		tedisInspected: 0,
		tedisUnavailable: 0,
		schedules: 0,
		guestReminders: 0,
		legacyHashedTargets: 0,
		tedisWithLegacyTargets: 0,
	};
	let lastId: string | undefined;
	let stopped = false;
	for (let at = 0; at < tedis.length; at += TEDI_CONCURRENCY) {
		const remaining = input.deadline - Date.now();
		if (remaining < TEDI_TIMEOUT_MS) {
			stopped = true;
			break;
		}
		const batch = tedis.slice(at, at + TEDI_CONCURRENCY);
		const results = await Promise.all(
			batch.map((tedi) =>
				agentAdminFetch(input.context, tedi, "/__admin/schedules", {
					method: "GET",
					timeoutMs: TEDI_TIMEOUT_MS,
				}),
			),
		);
		for (const result of results) {
			const body =
				"ok" in result && result.ok && isRecord(result.json)
					? result.json
					: null;
			const schedules =
				body?.ok === true && body.error == null && Array.isArray(body.schedules)
					? body.schedules
					: null;
			if (!schedules) {
				counts.tedisUnavailable++;
				continue;
			}
			counts.tedisInspected++;
			let legacy = 0;
			for (const raw of schedules) {
				if (!isRecord(raw)) continue;
				counts.schedules++;
				if (
					typeof raw.sessionTarget !== "string" ||
					!raw.sessionTarget.startsWith(GUEST_TARGET_PREFIX)
				)
					continue;
				counts.guestReminders++;
				if (raw.guestReminder == null) legacy++;
			}
			counts.legacyHashedTargets += legacy;
			if (legacy) counts.tedisWithLegacyTargets++;
		}
		lastId = batch.at(-1)?.id;
	}
	const more = stopped || tedis.length === TEDI_PAGE;
	return {
		rows: [counts],
		complete: !more && counts.tedisUnavailable === 0,
		nextCursor: more ? (lastId ?? input.cursor ?? null) : null,
		store: null,
	};
}
