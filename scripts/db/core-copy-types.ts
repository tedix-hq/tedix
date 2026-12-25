export type Row = Record<string, unknown>;

export type PgQuery = (
	sql: string,
	params: unknown[],
) => Promise<{ rows: Row[] }>;
