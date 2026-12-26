import { isRecord } from "@tedix/api-contract/utils/is-record";
import { listTediRuntimeTargetsPage } from "@tedix/db/queries/retention-backlog-report";
import { agentAdminFetch } from "../rpc/routers/tedis/runtime-admin";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";

type TediTarget = Awaited<
	ReturnType<typeof listTediRuntimeTargetsPage>
>[number];

const TEDI_PAGE = 50;
const TEDI_CONCURRENCY = 10;
// Every runtime call spends about 3 s opening its core-store scope; 5 s left
// tedis that needed slightly longer reported as unavailable on every run.
const TEDI_TIMEOUT_MS = 8_000;
const GUEST_TARGET_PREFIX = "workspace-reminder:";

/**
 * Makes one runtime call per live tedi in cursor order until the page or the
 * deadline ends. A tedi whose call fails is counted unavailable, never as
 * empty; the page is complete only when every tedi answered.
 */
async function scanTediRuntimes(
	input: ProductionReportRunInput,
	call: (tedi: TediTarget) => ReturnType<typeof agentAdminFetch>,
	inspect: (body: Record<string, unknown>) => boolean,
): Promise<{
	inspected: number;
	unavailable: number;
	complete: boolean;
	nextCursor: string | null;
}> {
	const tedis = await listTediRuntimeTargetsPage(input.context.db, {
		afterId: input.cursor,
		limit: TEDI_PAGE,
	});
	let inspected = 0;
	let unavailable = 0;
	let lastId: string | undefined;
	let stopped = false;
	for (let at = 0; at < tedis.length; at += TEDI_CONCURRENCY) {
		if (input.deadline - Date.now() < TEDI_TIMEOUT_MS) {
			stopped = true;
			break;
		}
		const batch = tedis.slice(at, at + TEDI_CONCURRENCY);
		const results = await Promise.all(batch.map(call));
		for (const result of results) {
			const body =
				"ok" in result && result.ok && isRecord(result.json)
					? result.json
					: null;
			if (body?.ok === true && body.error == null && inspect(body)) inspected++;
			else unavailable++;
		}
		lastId = batch.at(-1)?.id;
	}
	const more = stopped || tedis.length === TEDI_PAGE;
	return {
		inspected,
		unavailable,
		complete: !more && unavailable === 0,
		nextCursor: more ? (lastId ?? input.cursor ?? null) : null,
	};
}

function readAdmin(
	input: ProductionReportRunInput,
	path: "/__admin/schedules" | "/__admin/legacy-shapes",
) {
	return (tedi: TediTarget) =>
		agentAdminFetch(input.context, tedi, path, {
			method: "GET",
			timeoutMs: TEDI_TIMEOUT_MS,
		});
}

/**
 * Moves each live tedi's `session_entries` onto its migration chain, including
 * paused and inactive tedis; retired tedis are never addressed. Writes only the
 * stores that predate the chain (approval f6aeee6d).
 */
export async function runSessionEntriesUpgrade(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const counts = {
		storesWithoutSessionTable: 0,
		storesAlreadyCurrent: 0,
		storesUpgraded: 0,
		storesNotPreserved: 0,
		upgradedEntriesBefore: 0,
		upgradedEntriesAfter: 0,
	};
	const scan = await scanTediRuntimes(
		input,
		(tedi) =>
			agentAdminFetch(
				input.context,
				tedi,
				"/__internal/session-store/upgrade",
				{
					method: "POST",
					body: { agentName: tedi.isolateAgentId ?? tedi.slug },
					timeoutMs: TEDI_TIMEOUT_MS,
				},
			),
		(body) => {
			const { state, entriesBefore, entriesAfter } = body;
			if (typeof entriesBefore !== "number" || typeof entriesAfter !== "number")
				return false;
			if (state === "no_table") counts.storesWithoutSessionTable++;
			else if (state === "current") counts.storesAlreadyCurrent++;
			else if (state === "not_preserved") counts.storesNotPreserved++;
			else if (state === "upgraded") {
				counts.storesUpgraded++;
				counts.upgradedEntriesBefore += entriesBefore;
				counts.upgradedEntriesAfter += entriesAfter;
			} else return false;
			return true;
		},
	);
	return {
		rows: [
			{
				tedisInspected: scan.inspected,
				tedisUnavailable: scan.unavailable,
				...counts,
			},
		],
		complete: scan.complete && counts.storesNotPreserved === 0,
		nextCursor: scan.nextCursor,
		store: null,
	};
}

/** One row per live tedi: its schedules today, without their messages. */
export async function runCutoverRuntimeSchedules(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const rows: ProductionReportRun["rows"] = [];
	const read = readAdmin(input, "/__admin/schedules");
	const bodies = new Map<object, TediTarget>();
	const scan = await scanTediRuntimes(
		input,
		async (tedi) => {
			const result = await read(tedi);
			if ("json" in result && isRecord(result.json))
				bodies.set(result.json, tedi);
			return result;
		},
		(body) => {
			const tedi = bodies.get(body);
			if (!tedi || !Array.isArray(body.schedules)) return false;
			rows.push({
				tediId: tedi.id,
				tedi: tedi.slug,
				schedules: body.schedules
					.filter(isRecord)
					.filter((s) => s.callback !== "onParentMaintenance")
					.slice(0, 200)
					.map((s) =>
						`${s.name ?? s.callback} | ${s.expr ?? s.kind} | next ${s.nextRunAt ?? "none"}`.slice(
							0,
							500,
						),
					),
			});
			return true;
		},
	);
	return {
		rows,
		complete: scan.complete,
		nextCursor: scan.nextCursor,
		store: null,
	};
}

export async function runLegacyGuestReminders(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const counts = {
		schedules: 0,
		guestReminders: 0,
		legacyHashedTargets: 0,
		tedisWithLegacyTargets: 0,
	};
	const scan = await scanTediRuntimes(
		input,
		readAdmin(input, "/__admin/schedules"),
		(body) => {
			if (!Array.isArray(body.schedules)) return false;
			let legacy = 0;
			for (const raw of body.schedules) {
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
			return true;
		},
	);
	return {
		rows: [
			{
				tedisInspected: scan.inspected,
				tedisUnavailable: scan.unavailable,
				...counts,
			},
		],
		complete: scan.complete,
		nextCursor: scan.nextCursor,
		store: null,
	};
}

/** Counts the tedi runtime's `/__admin/legacy-shapes` reports. */
const RUNTIME_SHAPES = [
	"guestRemindersWithoutOwner",
	"subAgentRowsNotPathV2",
	"outboxEntriesWithoutClass",
	"pendingDailyEntries",
	"legacyPendingPush",
	"runtimeAdmissionPredatesChain",
	"sessionEntriesPredateChain",
] as const;

export async function runTediRuntimeLegacyShapes(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const totals = Object.fromEntries(
		RUNTIME_SHAPES.map((key) => [key, 0]),
	) as Record<(typeof RUNTIME_SHAPES)[number], number>;
	const scan = await scanTediRuntimes(
		input,
		readAdmin(input, "/__admin/legacy-shapes"),
		(body) => {
			const counts = RUNTIME_SHAPES.map((key) => body[key]);
			if (!counts.every((n) => typeof n === "number")) return false;
			RUNTIME_SHAPES.forEach((key, i) => {
				totals[key] += counts[i] as number;
			});
			return true;
		},
	);
	return {
		rows: [
			{
				tedisInspected: scan.inspected,
				tedisUnavailable: scan.unavailable,
				...totals,
			},
		],
		complete: scan.complete,
		nextCursor: scan.nextCursor,
		store: null,
	};
}
