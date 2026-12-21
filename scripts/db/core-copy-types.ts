export type Row = Record<string, unknown>;

export interface CopyTable {
	table: string;
	keys: string[];
	columns: Record<string, "value" | "json" | "boolean" | "epoch" | "timestamp">;
	/** Target identity column that preserves the source rowid. */
	sourceRowid?: string;
}

export interface CopySource {
	/** Identifies the installation, immutable capture/window and source table. */
	id: string;
	/** Source rowid upper bound when the reader knows the whole window. */
	highWater?: number;
	page(
		cursor: Row | null,
		limit: number,
	): Promise<{
		rows: Row[];
		next: Row | null;
	}>;
}

export type PgQuery = (
	sql: string,
	params: unknown[],
) => Promise<{ rows: Row[] }>;

export interface CopyReceipt {
	keys: Row[];
	sha256: string;
	/**
	 * Written insert-only, after the switch to Postgres: rows that already
	 * existed kept their Postgres values, so verification checks only that
	 * every key is present.
	 */
	insertOnly?: true;
}

export interface CopyState {
	format: "tedix-core-copy/v1";
	plan: string;
	tableHash: string;
	cursor: Row | null;
	pages: CopyReceipt[];
	done: boolean;
}
