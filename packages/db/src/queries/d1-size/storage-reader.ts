import { createDbQueryClient, type DbQueryClient } from "../../query-client";

/** Adapt the operator's read transport for the size probe and inventory queries. */
export function createD1StorageReader(
	read: (
		query: string,
		params: (string | number | null)[],
	) => Promise<{
		success: boolean;
		results: Record<string, unknown>[];
		meta?: { size_after?: number; rows_written?: number };
	}>,
): DbQueryClient {
	const binding = {
		prepare(query: string) {
			if (
				!/^\s*(SELECT\b|PRAGMA\s+(table_xinfo|index_xinfo)\s*\()/i.test(query)
			)
				throw new Error("D1 size adapter accepts inventory reads only");
			const statement = (params: (string | number | null)[]) => ({
				bind: (...values: (string | number | null)[]) => statement(values),
				all: () => read(query, params),
				run: () => read(query, params),
			});
			return statement([]);
		},
	};
	return createDbQueryClient(
		binding as unknown as Parameters<typeof createDbQueryClient>[0],
	);
}
