import { memberSubject } from "./member-subject";
import { and, eq, sql } from "drizzle-orm";
import { jsonParameter, jsonRead, pgTextArray } from "../core-store/pg-sql";
import type { DbQueryClient } from "../query-client";
import { organizationMembers } from "../schema-pg/tables/access";
import { connectionInstances } from "../schema-pg/tables/connections";
import { userConfigs } from "../schema-pg/tables/organizations";
import { recordAccountMarks } from "./connection-account-marks";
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
 * changed account also loses the problem its last check or call found.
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
	await recordAccountMarks(
		db,
		"refused",
		{ userId },
		new Map(changed.map((entry) => [entry, null])),
	);
}

/** What the last check found wrong with an account that was connected. */
export type PersonalAccountProblem = "missing" | "expired";

/**
 * A check's outcome for one account; null means no problem. An unnamed sign-in
 * can instead turn out to be the one a named account uses.
 */
export type PersonalAccountOutcome =
	| PersonalAccountProblem
	| { namedAccountId: string }
	| null;

/**
 * Accounts that need the person's attention, so pages can say so without
 * asking the sign-in provider. A named account is kept under its own ID, an
 * unnamed one under its entry above. An unnamed sign-in is recorded as missing
 * only beside a connected named account: otherwise not being in the record
 * above says so.
 */
const problemsKey = (userId: string) => ({
	userId,
	namespace: "connections.problems",
	key: "account",
});

/** Problems by account, and the named account that uses an unnamed sign-in. */
export async function readPersonalAccountOutcomes(
	db: DbQueryClient,
	userId: string,
): Promise<{
	problems: Map<string, PersonalAccountProblem>;
	sharedWith: Map<string, string>;
}> {
	const value = (await getUserConfig(db, problemsKey(userId)))?.value;
	return {
		problems: new Map(
			Object.entries(
				(value?.accounts ?? {}) as Record<string, PersonalAccountProblem>,
			),
		),
		sharedWith: new Map(
			Object.entries((value?.sharedWith ?? {}) as Record<string, string>),
		),
	};
}

/**
 * Save the outcome of a check per account. Leave out an account whose check
 * failed, so it keeps its last known state. `complete` marks a check of all the
 * person's accounts, with the providers that gave no answer and must be asked
 * again.
 */
export async function recordPersonalAccountChecks(
	db: DbQueryClient,
	userId: string,
	checked: ReadonlyMap<string, PersonalAccountOutcome>,
	complete?: { checkedAt: string; unchecked: readonly string[] },
) {
	if (!checked.size && !complete) return;
	const problems = Object.fromEntries(
		[...checked].flatMap(([account, problem]) =>
			typeof problem === "string" ? [[account, problem]] : [],
		),
	);
	const sharedWith = Object.fromEntries(
		[...checked].flatMap(([account, outcome]) =>
			outcome && typeof outcome === "object"
				? [[account, outcome.namedAccountId]]
				: [],
		),
	);
	const updated = (field: string, found: Record<string, string>) => {
		const stored = sql`coalesce(${jsonRead(userConfigs.value, [field], "json")}, '{}'::jsonb)`;
		const next = sql`((${stored} - ${pgTextArray([...checked.keys()])}::text[]) || ${jsonParameter(found)})`;
		return { next, changed: sql`${stored} IS DISTINCT FROM ${next}` };
	};
	const accounts = updated("accounts", problems);
	const shared = updated("sharedWith", sharedWith);
	const value = sql`${userConfigs.value} || jsonb_build_object('accounts', ${accounts.next}, 'sharedWith', ${shared.next}) || ${jsonParameter({ ...complete })}`;
	const changed = complete
		? undefined
		: sql`(${accounts.changed} OR ${shared.changed})`;
	const key = problemsKey(userId);
	if (
		!complete &&
		!Object.keys(problems).length &&
		!Object.keys(sharedWith).length
	) {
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
				sharedWith,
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
			SELECT DISTINCT ${memberSubject(organizationMembers.userId)} AS user_id
			FROM ${organizationMembers}
			WHERE ${organizationMembers.status} = 'active' AND ${organizationMembers.kind} = 'human'
				AND ${organizationMembers.userId} IS NOT NULL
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
