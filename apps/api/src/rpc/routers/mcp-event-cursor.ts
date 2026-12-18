export const EMPTY_POSITION = { at: "", id: "" };

/** Fetches one row past `limit` so `hasMore` is known without a count query. */
export async function readPage<T>(
	limit: number,
	list: (fetchLimit: number) => Promise<T[]>,
) {
	const rows = await list(limit + 1);
	const page = rows.slice(0, limit);
	return { page, last: page.at(-1), hasMore: rows.length > limit };
}
