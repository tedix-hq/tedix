// Adapted and modified from Cloudflare OS under Apache-2.0; see THIRD_PARTY_NOTICES.md.
import {
	type CodeChangeRow,
	selectUnappliedRows,
	type StreamPosition,
} from "./wire";

/** Incoming rows held by generation and revision until the client can apply them in order. */
export class HeldRows {
	readonly #byGeneration = new Map<number, Map<number, CodeChangeRow>>();

	hold(position: StreamPosition, rows: readonly CodeChangeRow[]): void {
		// Keep batches that cannot be applied yet: a later delivery may fill the gap, or a
		// future generation may require a rebuild before these rows can be applied.
		for (const row of selectUnappliedRows(position, rows) ?? rows) {
			let generationRows = this.#byGeneration.get(row.generation);
			if (generationRows === undefined) {
				generationRows = new Map();
				this.#byGeneration.set(row.generation, generationRows);
			}
			// First copy wins. OT cannot apply the same revision twice.
			if (!generationRows.has(row.revision))
				generationRows.set(row.revision, row);
		}
	}

	next(position: StreamPosition): CodeChangeRow | undefined {
		for (const generation of this.#byGeneration.keys()) {
			if (generation < position.generation)
				this.#byGeneration.delete(generation);
		}
		const generationRows = this.#byGeneration.get(position.generation);
		if (generationRows === undefined) return undefined;
		for (const revision of generationRows.keys()) {
			if (revision <= position.revision) generationRows.delete(revision);
		}
		return generationRows.get(position.revision + 1);
	}

	hasFutureGeneration(currentGeneration: number): boolean {
		for (const [generation, rows] of this.#byGeneration) {
			if (generation > currentGeneration && rows.size > 0) return true;
		}
		return false;
	}
}
