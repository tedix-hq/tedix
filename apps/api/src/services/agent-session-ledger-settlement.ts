import {
	type LedgerRowRef,
	parseLedgerLanes,
	parseLedgerMentions,
	parseReflectedMerges,
	parseReflectedUpdates,
} from "@tedix/context-core/request-ledger";
import type { AgentSessionRequestUpdate } from "@tedix/db/queries/agent-session-turn-reads";
import type { AgentSessionRequestRow } from "@tedix/db/schema/agent-session-requests";

const LEDGER_SILENCE_TURNS = 5;

export function reconcileReflectedRequests(
	raw: string | null,
	{
		prompt,
		byRef,
		openRefs,
		source,
		currentSource,
		sourceAt,
	}: {
		prompt: LedgerRowRef[];
		byRef: ReadonlyMap<string, AgentSessionRequestRow>;
		openRefs: ReadonlySet<string>;
		source: string;
		currentSource: string;
		sourceAt: string;
	},
): AgentSessionRequestUpdate[] | null {
	// Evidence may come from the turn or from its activity (a tool result).
	const reflected = parseReflectedUpdates(raw, openRefs, source);
	if (!reflected) return null;
	const currentRefs = new Set(
		(parseReflectedUpdates(raw, openRefs, currentSource) ?? []).map(
			(update) => update.ref,
		),
	);
	const updated = reflected.flatMap((update) => {
		const row = byRef.get(update.ref)!;
		if (row.status === update.status && !currentRefs.has(update.ref)) return [];
		const obsoleteUiChoice =
			update.status === "cancelled" &&
			update.operational &&
			row.kind === "ask" &&
			/\b(tabs?|panels?|layout|navigation|sidebar)\b/i.test(row.text) &&
			!/\b(approv\w*|auth\w*|consent|permission|credentials?|passwords?|tokens?|keys?|publish\w*|send|delete|archive|budget|billing|payment|pricing|legal|licen[cs]e|identity|access|public|private|personal|rules?|policy|policies|accept|reject|trust|logins?|sessions?|limits?|rates?)\b/i.test(
				row.text,
			);
		if (update.status === "cancelled" && !obsoleteUiChoice) return [];
		if (
			row.kind === "ask" &&
			!obsoleteUiChoice &&
			(update.status !== "done" ||
				!update.operational ||
				/\b(approv\w*|authoriz\w*|consent|permission|credentials?|tokens?|keys?|decide|choose|whether|publish\w*|send|delete|remove)\b/i.test(
					row.text,
				))
		)
			return [];

		return [{ id: row.id, status: update.status, evidence: update.evidence }];
	});
	const merges = parseReflectedMerges(raw, prompt);
	const mergedIds = new Set(merges.map((merge) => byRef.get(merge.ref)!.id));
	const changes: AgentSessionRequestUpdate[] = [
		...updated.filter((update) => !mergedIds.has(update.id)),
		...merges.map((merge) => ({
			id: byRef.get(merge.ref)!.id,
			status: "cancelled" as const,
			evidence: `Merged into ${byRef.get(merge.into)!.id}: ${merge.evidence}`,
		})),
	];
	const mentioned = parseLedgerMentions(raw, openRefs, currentSource);
	const changeById = new Map(changes.map((change) => [change.id, change]));
	const lanes = parseLedgerLanes(raw, openRefs, currentSource);
	for (const [ref, row] of byRef) {
		if (
			!openRefs.has(ref) ||
			(row.lastReflectedAt &&
				Date.parse(row.lastReflectedAt) >= Date.parse(sourceAt))
		)
			continue;
		const lane = lanes.get(ref);
		const inheritedRunning = merges.some(
			(merge) => merge.into === ref && byRef.get(merge.ref)?.laneRunning,
		);
		const running = lane?.running ?? (row.laneRunning || inheritedRunning);
		const changed = changeById.get(row.id);
		const touched = mentioned.has(ref) || currentRefs.has(ref) || Boolean(lane);
		const count = touched ? 0 : row.turnsUnaddressed + 1;
		const atRisk =
			!changed &&
			row.kind !== "ask" &&
			row.kind !== "open_loop" &&
			row.status !== "waiting_on_user" &&
			count >= LEDGER_SILENCE_TURNS &&
			!running;
		const change: AgentSessionRequestUpdate = changed ?? {
			id: row.id,
			status: atRisk ? "dropped_risk" : row.status,
			evidence:
				lane?.evidence ??
				mentioned.get(ref) ??
				(atRisk
					? (row.evidence ??
						`${count} turns without mention; no running lane for request: "${row.text}"`)
					: null),
		};
		change.turnsUnaddressed = touched || changed ? 0 : count;
		change.laneRunning =
			change.status === "done" || change.status === "cancelled"
				? false
				: running;
		change.lastReflectedAt = sourceAt;
		if (!changed) changes.push(change);
	}
	return changes;
}
