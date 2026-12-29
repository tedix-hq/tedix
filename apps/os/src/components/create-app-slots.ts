import {
	sheetColumnMatch,
	type StarterColumn,
} from "@tedix/api-contract/utils/os-app-starter-columns";
import type { OsAppStarterSlot } from "@tedix/api-contract/schemas/os-workspace-resources";

/**
 * The sheet each slot of a starter reads unless the person picks another: the
 * workspace sheet that has the most of the columns the starter reads, each
 * sheet for one slot only. A slot no sheet fits stays unconnected.
 */
export function suggestedSheets(
	slots: readonly Pick<OsAppStarterSlot, "slot" | "label">[],
	columns: ReadonlyMap<string, readonly StarterColumn[]>,
	sheetHeaders: ReadonlyMap<string, ReadonlySet<string>>,
) {
	const suggested = new Map<string, string>();
	const used = new Set<string>();
	for (const { slot } of slots) {
		const wanted = columns.get(slot);
		let best = 0;
		for (const [sheetId, headers] of wanted ? sheetHeaders : []) {
			const match = used.has(sheetId) ? 0 : sheetColumnMatch(wanted!, headers);
			if (match <= best) continue;
			best = match;
			suggested.set(slot, sheetId);
		}
		const sheetId = suggested.get(slot);
		if (sheetId) used.add(sheetId);
	}
	return suggested;
}
