import type { skillEntries, skillSchedules } from "../schema/cognitive";
import type { osBlueprints } from "../schema/os-blueprints";
import type { tedis } from "../schema/tedis";
import type { FactoryScoreboardEntry } from "./factory-scoreboard";

type FactoryCount = { key: string; count: number };
type FactoryResult = Pick<
	NonNullable<FactoryScoreboardEntry["lastResult"]>,
	"id" | "title" | "at"
> & { key: string };

interface FactoryScoreboardRows {
	tediRows: Pick<typeof tedis.$inferSelect, "id" | "name">[];
	scheduleRows: (Pick<
		typeof skillSchedules.$inferSelect,
		"skillId" | "tediId" | "cron" | "enabled"
	> &
		Pick<typeof skillEntries.$inferSelect, "title">)[];
	blueprintRows: Pick<typeof osBlueprints.$inferSelect, "id" | "name">[];
	runRows: (Pick<
		FactoryScoreboardEntry,
		"runs" | "succeeded" | "tediId" | "lastRunAt"
	> & { key: string })[];
	outputRows: FactoryCount[];
	workRows: FactoryCount[];
	lastOutputRows: FactoryResult[];
	lastWorkRows: FactoryResult[];
}

export function aggregateFactoryScoreboard({
	tediRows,
	scheduleRows,
	blueprintRows,
	runRows,
	outputRows,
	workRows,
	lastOutputRows,
	lastWorkRows,
}: FactoryScoreboardRows): FactoryScoreboardEntry[] {
	const tediNames = new Map(tediRows.map((row) => [row.id, row.name]));
	const runs = new Map(runRows.map((row) => [row.key, row]));
	const outputs = new Map(
		outputRows.map((row) => [row.key, Number(row.count)]),
	);
	const work = new Map(workRows.map((row) => [row.key, Number(row.count)]));
	const lastOutput = new Map(lastOutputRows.map((row) => [row.key, row]));
	const lastWork = new Map(lastWorkRows.map((row) => [row.key, row]));

	const entry = (
		key: string,
		base: Pick<
			FactoryScoreboardEntry,
			"kind" | "id" | "name" | "cron" | "paused" | "tediId"
		>,
	): FactoryScoreboardEntry => {
		const run = runs.get(key);
		const tediId = base.tediId ?? run?.tediId ?? null;
		const output = lastOutput.get(key);
		const closed = lastWork.get(key);
		// Both timestamps come back normalized to `YYYY-MM-DD HH:MM:SS`, so they compare as text.
		const newest =
			output && closed
				? output.at >= closed.at
					? output
					: closed
				: (output ?? closed);
		const succeeded = Number(run?.succeeded ?? 0);
		const outputCount = outputs.get(key) ?? 0;
		const workClosed = work.get(key) ?? 0;
		return {
			...base,
			tediId,
			tediName: tediId ? (tediNames.get(tediId) ?? null) : null,
			runs: Number(run?.runs ?? 0),
			succeeded,
			lastRunAt: run?.lastRunAt ?? null,
			outputs: outputCount,
			workClosed,
			lastResult: newest
				? {
						kind: newest === output ? "output" : "work_item",
						id: newest.id,
						title: newest.title,
						at: newest.at,
					}
				: null,
			idle:
				!base.paused && succeeded > 0 && outputCount === 0 && workClosed === 0,
		};
	};

	return [
		...scheduleRows
			.filter((row) => row.enabled || runs.has(`skill:${row.skillId}`))
			.map((row) =>
				entry(`skill:${row.skillId}`, {
					kind: "skill_loop",
					id: row.skillId,
					name: row.title,
					cron: row.cron,
					paused: !row.enabled,
					tediId: row.tediId,
				}),
			),
		...blueprintRows.map((row) =>
			entry(`blueprint:${row.id}`, {
				kind: "blueprint",
				id: row.id,
				name: row.name,
				cron: null,
				paused: false,
				tediId: null,
			}),
		),
	].sort(
		(a, b) =>
			(a.tediName ?? "￿").localeCompare(b.tediName ?? "￿") ||
			a.name.localeCompare(b.name),
	);
}
