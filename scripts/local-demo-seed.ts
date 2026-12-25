#!/usr/bin/env bun
/** Seeds the local owner, tedi and workspace `bun run-local --demo` starts with. */
import { readFileSync } from "node:fs";
import { runLocalPostgresSql } from "@tedix/db/test/local-postgres";
import {
	LOCAL_CORE_DATABASE_URL_ENV,
	localCoreDatabaseUrl,
} from "./lib/local-core-postgres";

const url = localCoreDatabaseUrl();
if (!url) throw new Error(`Local seeding needs ${LOCAL_CORE_DATABASE_URL_ENV}`);
await runLocalPostgresSql(
	url,
	readFileSync(new URL("./local-demo-seed.sql", import.meta.url), "utf8"),
);
