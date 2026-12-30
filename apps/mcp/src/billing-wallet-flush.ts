import type { WalletEvent } from "@tedix/db/queries/durable-sqlite/billing-wallet";
import type { WalletFlushGroup } from "@tedix/db/queries/billing/wallet-flush";

/** Aggregate claimed events per kind, subject and period; never-settled runs count as one anonymous load. */
export function flushGroups(rows: WalletEvent[]): WalletFlushGroup[] {
	const groups = new Map<
		string,
		WalletFlushGroup & { events: [number, number][] }
	>();
	for (const row of rows) {
		const key = [
			row.kind,
			row.periodStart,
			row.periodEnd,
			row.tediId ?? "",
			row.userId ?? "",
		].join("|");
		const at = new Date(row.at).toISOString();
		const group = groups.get(key) ?? {
			key,
			kind: row.kind,
			tediId: row.tediId,
			userId: row.userId,
			periodStart: row.periodStart,
			periodEnd: row.periodEnd,
			credits: 0,
			anonymousLoads: 0,
			namedLoads: 0,
			runs: 0,
			firstAt: at,
			events: [],
		};
		const credits =
			row.toolRunMicroCredits === null
				? row.credits
				: row.toolRunMicroCredits / 1_000_000;
		group.credits += credits;
		group.events.push([row.at, credits]);
		if (row.kind === "code_run")
			group.anonymousLoads += row.settled ? row.anonymousLoads : 1;
		group.namedLoads += row.namedLoads;
		group.runs += 1;
		if (at < group.firstAt) group.firstAt = at;
		groups.set(key, group);
	}
	return [...groups.values()];
}
