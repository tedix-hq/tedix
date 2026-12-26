import { and, eq, sql } from "drizzle-orm";
import { jsonParameter, jsonRead, pgTextArray } from "../core-store/pg-sql";
import type { DbQueryClient } from "../query-client";
import {
	connectionInstances,
	organizationMembers,
	userConfigs,
} from "../schema-pg/core";
import {
	buildUpsertUserConfigStatement,
	getUserConfig,
	putUserConfig,
} from "./user-configs";

/**
 * Providers a person was signed in to without a named account when last seen.
 * Like connection instances, the record belongs to the sign-in subject.
 */
const recordKey = (userId: string) => ({
	userId,
	namespace: "connections.unnamed",
	key: "account",
});

/** A sign-in works in every organization, a saved API key only in its own. */
export function personalConnectionEntry(
	providerId: string,
	apiKeyOrganizationId?: string,
) {
	return apiKeyOrganizationId
		? `${apiKeyOrganizationId}:${providerId}`
		: providerId;
}

/** Null until the person's sign-ins have been listed once. */
export async function readPersonalConnections(
	db: DbQueryClient,
	userId: string,
): Promise<Set<string> | null> {
	const row = await getUserConfig(db, recordKey(userId));
	const entries = row?.value.entries;
	return Array.isArray(entries) ? new Set(entries.map(String)) : null;
}

/** Record a complete first list. An existing record is newer and is kept. */
export async function createPersonalConnections(
	db: DbQueryClient,
	userId: string,
	entries: readonly string[],
) {
	await putUserConfig(db, {
		...recordKey(userId),
		value: { entries: [...entries] },
		expectedRevision: 0,
	});
}

/**
 * Apply changes to an existing record; a partial one would hide accounts. A
 * changed account also loses the problem its last check found.
 */
export async function updatePersonalConnections(
	db: DbQueryClient,
	userId: string,
	change: {
		connected?: readonly string[];
		disconnected?: readonly string[];
	},
) {
	const connected = change.connected ?? [];
	const changed = [...connected, ...(change.disconnected ?? [])];
	if (!changed.length) return;
	const { namespace, key } = recordKey(userId);
	await db
		.update(userConfigs)
		.set({
			value: sql`jsonb_set(${userConfigs.value}, '{entries}', ((${jsonRead(userConfigs.value, ["entries"], "json")}) - ${pgTextArray(changed)}::text[]) || ${jsonParameter(connected)})`,
			revision: sql`${userConfigs.revision} + 1`,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(userConfigs.userId, userId),
				eq(userConfigs.namespace, namespace),
				eq(userConfigs.key, key),
			),
		);
	await recordPersonalAccountChecks(
		db,
		userId,
		new Map(changed.map((entry) => [entry, null])),
	);
}

/** What the last check found wrong with an account that was connected. */
export type PersonalAccountProblem = "missing" | "expired";

/**
 * Accounts that need the person's attention, so pages can say so without
 * asking the sign-in provider. A named account is kept under its own ID, an
 * unnamed one under its entry above.
 */
const problemsKey = (userId: string) => ({
	userId,
	namespace: "connections.problems",
	key: "account",
});

/** Null until something was recorded for this person. */
export async function readPersonalAccountProblems(
	db: DbQueryClient,
	userId: string,
): Promise<Map<string, PersonalAccountProblem> | null> {
	const row = await getUserConfig(db, problemsKey(userId));
	return row
		? new Map(
				Object.entries(
					row.value.accounts as Record<string, PersonalAccountProblem>,
				),
			)
		: null;
}

/**
 * Save the outcome of a check per account; null means no problem. Leave out an
 * account whose check failed, so it keeps its last known state. `complete`
 * marks a check of all the person's accounts, with the providers that gave no
 * answer and must be asked again.
 */
export async function recordPersonalAccountChecks(
	db: DbQueryClient,
	userId: string,
	checked: ReadonlyMap<string, PersonalAccountProblem | null>,
	complete?: { checkedAt: string; unchecked: readonly string[] },
) {
	if (!checked.size && !complete) return;
	const problems = Object.fromEntries(
		[...checked].flatMap(([account, problem]) =>
			problem ? [[account, problem]] : [],
		),
	);
	const stored = jsonRead(userConfigs.value, ["accounts"], "json");
	const next = sql`((${stored}) - ${pgTextArray([...checked.keys()])}::text[]) || ${jsonParameter(problems)}`;
	const value = sql`${userConfigs.value} || jsonb_build_object('accounts', ${next}) || ${jsonParameter({ ...complete })}`;
	const changed = complete
		? undefined
		: sql`(${stored}) IS DISTINCT FROM (${next})`;
	const key = problemsKey(userId);
	if (!complete && !Object.keys(problems).length) {
		// Nothing to report, so a person without a record needs none.
		await db
			.update(userConfigs)
			.set({
				value,
				revision: sql`${userConfigs.revision} + 1`,
				updatedAt: new Date().toISOString(),
			})
			.where(
				and(
					eq(userConfigs.userId, userId),
					eq(userConfigs.namespace, key.namespace),
					eq(userConfigs.key, key.key),
					changed,
				),
			);
		return;
	}
	await buildUpsertUserConfigStatement(
		db,
		{
			...key,
			value: {
				accounts: problems,
				...(complete && {
					checkedAt: complete.checkedAt,
					unchecked: [...complete.unchecked],
				}),
			},
		},
		value,
		changed,
	);
}

/**
 * Members whose accounts were not all checked since `dueAt`: people never
 * checked first, then the longest ago. Someone already checked who has no
 * account and no unanswered provider is left out. `unchecked` is null for a
 * person whose providers were never all asked.
 */
export async function listPeopleDueForAccountCheck(
	db: DbQueryClient,
	dueAt: string,
	limit: number,
): Promise<{ userId: string; unchecked: string[] | null }[]> {
	return db.all<{ userId: string; unchecked: string[] | null }>(sql`
		SELECT person.user_id AS "userId", problems.value -> 'unchecked' AS "unchecked"
		FROM (
			SELECT DISTINCT ${organizationMembers.descopeUserId} AS user_id
			FROM ${organizationMembers}
			WHERE ${organizationMembers.status} = 'active' AND ${organizationMembers.kind} = 'human'
		) person
		LEFT JOIN user_configs problems ON problems.user_id = person.user_id
			AND problems.namespace = ${problemsKey("").namespace} AND problems.key = ${problemsKey("").key}
		LEFT JOIN user_configs unnamed ON unnamed.user_id = person.user_id
			AND unnamed.namespace = ${recordKey("").namespace} AND unnamed.key = ${recordKey("").key}
		WHERE problems.value -> 'unchecked' IS NULL
			OR (problems.value ->> 'checkedAt' < ${dueAt} AND (
				problems.value -> 'unchecked' <> '[]'::jsonb
				OR problems.value -> 'accounts' <> '{}'::jsonb
				OR unnamed.value -> 'entries' <> '[]'::jsonb
				OR EXISTS (
					SELECT 1 FROM ${connectionInstances}
					WHERE ${connectionInstances.ownerUserId} = person.user_id
						AND ${connectionInstances.organizationId} IS NULL
						AND ${connectionInstances.tokenIds} <> '[]'::jsonb
				)
			))
		ORDER BY problems.value -> 'unchecked' IS NOT NULL, problems.value ->> 'checkedAt' NULLS FIRST, person.user_id
		LIMIT ${limit}
	`);
}
