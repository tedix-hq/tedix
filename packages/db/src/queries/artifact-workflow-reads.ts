import { type TenantScope, normalizeTenantScope } from "../tenant-scope";

import { and, asc, eq, like, notLike, or, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreStore } from "../core-store/dialect";
import { coreTable } from "../core-store/client";
import {
	type SkillRunArtifact,
	skillRunArtifacts as d1SkillRunArtifacts,
} from "../schema/cognitive";
import { artifactRunScope } from "./artifact-scope";

function stepPathPredicate(db: DbClient) {
	const skillRunArtifacts = coreTable(db, d1SkillRunArtifacts);
	return or(
		like(skillRunArtifacts.path, "steps/%"),
		like(skillRunArtifacts.path, "epochs/%/steps/%"),
	);
}

export type WorkflowStepArtifactKind =
	| "attempt"
	| "rollback"
	| "tool_call"
	| "sleep"
	| "sleep_until"
	| "wait_for_event"
	| "other";

export interface WorkflowArtifactPageOptions {
	limit?: number;
	offset?: number;
	stepName?: string;
	kind?: WorkflowStepArtifactKind;
	attempt?: number;
}

function stepNamePathPredicate(db: DbClient, stepName: string | undefined) {
	const skillRunArtifacts = coreTable(db, d1SkillRunArtifacts);
	if (!stepName) return undefined;
	// The runtime escapes dots because the shared artifact path validator rejects
	// every `..` sequence. Keep SQL-first filtering byte-identical to that
	// canonical path component; exact parsed-name filtering remains authoritative.
	const encoded = `x:${encodeURIComponent(stepName).replaceAll(".", "%2E")}`;
	// encodeURIComponent deliberately leaves *, ?, and brackets in a few edge
	// cases. Skip the GLOB optimization for those names; the API's exact parsed
	// record filter remains authoritative.
	if (/[*?[\]]/.test(encoded)) return undefined;
	if (coreStore(db) === "postgres") {
		const component = encoded.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
		return or(
			sql`starts_with(${skillRunArtifacts.path}, ${`steps/${encoded}/`})`,
			sql`${skillRunArtifacts.path} ~ ${`^epochs/.*/steps/${component}/`}`,
		);
	}
	return or(
		sql`${skillRunArtifacts.path} GLOB ${`steps/${encoded}/*`}`,
		sql`${skillRunArtifacts.path} GLOB ${`epochs/*/steps/${encoded}/*`}`,
	);
}

function stepKindPathPredicate(
	db: DbClient,
	kind: WorkflowStepArtifactKind | undefined,
) {
	const skillRunArtifacts = coreTable(db, d1SkillRunArtifacts);
	if (!kind || kind === "other") return undefined;
	if (kind === "tool_call") {
		return like(skillRunArtifacts.path, "%/calls/%");
	}
	if (kind === "attempt") {
		return and(
			like(skillRunArtifacts.path, "%/attempts/%"),
			notLike(skillRunArtifacts.path, "%/calls/%"),
			notLike(skillRunArtifacts.path, "%/rollback.json"),
		);
	}
	if (kind === "rollback") {
		return or(
			like(skillRunArtifacts.path, "%/rollback.json"),
			like(skillRunArtifacts.path, "%/rollbacks/%"),
		);
	}
	const leaf =
		kind === "sleep"
			? "sleep.json"
			: kind === "sleep_until"
				? "sleepUntil.json"
				: "waitForEvent.json";
	return like(skillRunArtifacts.path, `%/${leaf}`);
}

/** Bounded step records excluding nested MCP call receipts. */
export async function listRunWorkflowStepArtifacts(
	db: DbClient,
	tenantScope: TenantScope,
	runId: string,
	options: WorkflowArtifactPageOptions = {},
): Promise<SkillRunArtifact[]> {
	const skillRunArtifacts = coreTable(db, d1SkillRunArtifacts);
	tenantScope = normalizeTenantScope(tenantScope);
	const structured = and(
		stepPathPredicate(db),
		stepNamePathPredicate(db, options.stepName),
		stepKindPathPredicate(db, options.kind),
		options.kind === "tool_call"
			? like(skillRunArtifacts.path, "%/calls/%")
			: notLike(skillRunArtifacts.path, "%/calls/%"),
	);
	return db
		.select()
		.from(skillRunArtifacts)
		.where(
			and(
				eq(skillRunArtifacts.runId, runId),
				artifactRunScope(db, tenantScope, skillRunArtifacts.runId),
				structured,
			),
		)
		.orderBy(asc(skillRunArtifacts.createdAt), asc(skillRunArtifacts.path))
		.limit(Math.min(Math.max(options.limit ?? 500, 1), 501))
		.offset(Math.max(options.offset ?? 0, 0));
}

/** Bounded MCP call receipts selected in SQL before any inline/R2 parsing. */
export async function listRunWorkflowCallArtifacts(
	db: DbClient,
	tenantScope: TenantScope,
	runId: string,
	options: WorkflowArtifactPageOptions = {},
): Promise<SkillRunArtifact[]> {
	const skillRunArtifacts = coreTable(db, d1SkillRunArtifacts);
	tenantScope = normalizeTenantScope(tenantScope);
	return db
		.select()
		.from(skillRunArtifacts)
		.where(
			and(
				eq(skillRunArtifacts.runId, runId),
				artifactRunScope(db, tenantScope, skillRunArtifacts.runId),
				and(
					stepPathPredicate(db),
					like(skillRunArtifacts.path, "%/calls/%"),
					stepNamePathPredicate(db, options.stepName),
					options.attempt
						? eq(skillRunArtifacts.attempt, options.attempt)
						: undefined,
				),
			),
		)
		.orderBy(asc(skillRunArtifacts.createdAt), asc(skillRunArtifacts.path))
		.limit(Math.min(Math.max(options.limit ?? 500, 1), 501))
		.offset(Math.max(options.offset ?? 0, 0));
}
