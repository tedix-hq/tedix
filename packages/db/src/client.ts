/**
 * Database Client Factory
 * Creates Drizzle ORM instances for Cloudflare D1
 */

import { drizzle } from "drizzle-orm/d1";
import * as schema from "./schema/index";
import { getD1Relations } from "./schema/relations";
import { observeD1 } from "./slow-query";

export function createDbClient(d1: D1Database) {
	return drizzle(observeD1(d1), { relations: getD1Relations() });
}

export type DbClient = ReturnType<typeof createDbClient>;

export { schema };
