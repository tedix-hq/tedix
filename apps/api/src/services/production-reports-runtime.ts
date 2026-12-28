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
		(tedi) =>
			agentAdminFetch(input.context, tedi, "/__admin/legacy-shapes", {
				method: "GET",
				timeoutMs: TEDI_TIMEOUT_MS,
			}),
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
