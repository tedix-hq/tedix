import type { SQL, SQLWrapper } from "drizzle-orm";
import { jsonRead } from "../../core-store/dialect";

/** json_type text on D1; #>> text on Postgres. */
export function jgetText(
	db: object,
	doc: SQLWrapper,
	path: readonly string[],
): SQL {
	return jsonRead(db, doc, path, "text");
}
export function jgetNumber(
	db: object,
	doc: SQLWrapper,
	path: readonly string[],
): SQL {
	return jsonRead(db, doc, path, "number");
}
