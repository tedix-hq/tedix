import type { ORPCError } from "@orpc/server";
import {
	isPostgresUniqueViolation,
	isUniqueConstraintError,
} from "@tedix/db/utils/unique-constraint";
import { createError, createErrorWithData, ErrorCodes } from "../orpc";

type PgErrorFields = {
	code?: unknown;
	sqlState?: unknown;
	constraint?: unknown;
	constraint_name?: unknown;
	table?: unknown;
	table_name?: unknown;
};

/** Postgres unique-index names (the violated constraint) → their table. */
const UNIQUE_CONSTRAINT_TABLES: Record<string, string> = {
	os_workspaces_org_id_unique: "os_workspaces",
	os_workspaces_org_name_unique: "os_workspaces",
	os_blueprints_org_name_unique: "os_blueprints",
	os_blueprint_revisions_blueprint_revision_unique: "os_blueprint_revisions",
};

/**
 * The table whose unique index a violation names: D1/SQLite text
 * (`UNIQUE constraint failed: os_workspaces.organization_id, os_workspaces.name`)
 * or a Postgres 23505 error carrying the table or constraint name.
 *
 * The gallery import writes its blueprint copy and its workspace in ONE batch,
 * so both names can lose the race in the same statement set; the retry loop
 * must renumber only for a blueprint-name collision. Returns null when the
 * driver error does not name a table — the caller then treats the failure as
 * retryable, which is the pre-existing behaviour.
 */
export function uniqueConstraintTable(error: unknown): string | null {
	for (let cursor = error; cursor instanceof Error; cursor = cursor.cause) {
		const match = /unique constraint failed:\s*([a-z0-9_]+)\./i.exec(
			cursor.message,
		);
		if (match?.[1]) return match[1];
		if (!isPostgresUniqueViolation(cursor)) continue;
		const fields = cursor as Error & PgErrorFields;
		const constraint = fields.constraint_name ?? fields.constraint;
		if (typeof constraint === "string") {
			const table = UNIQUE_CONSTRAINT_TABLES[constraint];
			if (table) return table;
		}
		const table = fields.table_name ?? fields.table;
		if (typeof table === "string" && table) return table;
	}
	return null;
}

/** Rethrow a D1 unique-index violation as a CONFLICT the caller can act on. */
export function rethrowNameConflict(error: unknown, message: string): never {
	if (isUniqueConstraintError(error)) {
		throw createError(ErrorCodes.CONFLICT, message, error);
	}
	throw error;
}

export function revisionConflict(
	subject: "Gadget" | "Blueprint" | "Output",
	expectedRevision: number,
	currentRevision: number | null,
): ORPCError<
	"CONFLICT",
	{ expectedRevision: number; currentRevision: number | null }
> {
	return createErrorWithData(
		ErrorCodes.CONFLICT,
		`${subject === "Gadget" ? "App" : subject} revision compare-and-swap lost against a concurrent revision write`,
		{ expectedRevision, currentRevision },
	);
}
