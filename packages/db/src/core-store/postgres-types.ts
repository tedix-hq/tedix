import { pgRawTextOids } from "drizzle-orm/pg-core";
import pg from "pg";

// int8 as a JS number, as D1 returned it (pg defaults to a string). Global for
// this isolate's pg parsers, which Drizzle's node-postgres session falls back to.
pg.types.setTypeParser(20, Number);

// Keep time and timetz text for Tedix raw statements as well as RC6 codec inputs.
const RAW_TEXT_TYPES = new Set([...pgRawTextOids, 1083, 1266]);
export const RAW_TYPES = {
	getTypeParser: ((typeId: number, format?: "text" | "binary") =>
		RAW_TEXT_TYPES.has(typeId)
			? (value: string) => value
			: pg.types.getTypeParser(
					typeId,
					format,
				)) as typeof pg.types.getTypeParser,
};
