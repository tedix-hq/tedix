/**
 * Remember accounts their provider no longer accepts, and tell the organization
 * owner once about an organization account.
 *
 * Only the provider's own "not accepted" answer marks an account. A timeout, a
 * rate limit or a server error says nothing about it. The mark goes when a call
 * works again or somebody connects the account again.
 */

import type { SelectedConnectionCredential } from "@tedix/api-contract/schemas/connection-credentials";
import { buildConnectionSetupUrl } from "@tedix/api-contract/utils/connection-capabilities";
import { and, eq, sql } from "drizzle-orm";
import { jsonRead, pgTextArray } from "../core-store/pg-sql";
import type { DbQueryClient } from "../query-client";
import { workInteractions } from "../schema-pg/tables/work-interactions";
import {
	type AccountOwner,
	readAccountMarks,
	recordAccountMarks,
} from "./connection-account-marks";
import { getConnectionInstance } from "./connection-instances";
import { getConnectionProviderByDescopeAppId } from "./connection-providers";
import {
	personalConnectionEntry,
	readPersonalAccountOutcomes,
} from "./personal-connection-records";
import { resolveRecipient, resolveWorkContext } from "./skill-stop-notice";
import { createWorkInteraction } from "./work-items/interaction-creation";
import { cancelWorkInteraction } from "./work-items/interaction-transitions";

/** `metadata.schema` of the "account no longer accepted" inbox item. */
export const ACCOUNT_REFUSED_SCHEMA = "tedix.account-refused.v1";

/** Calls that fail together are one refusal, so a later one confirms it. */
const CONFIRM_AFTER_MS = 60_000;

const system = { type: "system", id: "tedix" } as const;

/** The account a credential belongs to, as Connections lists it. */
async function accountKey(
	db: DbQueryClient,
	credential: SelectedConnectionCredential,
): Promise<string> {
	const { providerId, connectionInstanceId, organizationId } = credential;
	if (connectionInstanceId) return connectionInstanceId;
	if (credential.scope === "tenant") return providerId;
	const [{ sharedWith }, provider] = await Promise.all([
		readPersonalAccountOutcomes(db, credential.userId),
		getConnectionProviderByDescopeAppId(db, providerId),
	]);
	return (
		sharedWith.get(providerId) ??
		personalConnectionEntry(
			providerId,
			provider?.type === "api_key" ? organizationId : undefined,
		)
	);
}

/** Record whether a provider accepted the account a call used. */
export async function noteAccountAnswer(
	db: DbQueryClient,
	credential: SelectedConnectionCredential,
	accepted: boolean,
	now = new Date().toISOString(),
): Promise<void> {
	const owner =
		credential.scope === "user"
			? { userId: credential.userId }
			: { organizationId: credential.organizationId };
	const marks = await readAccountMarks(db, "refused", owner);
	if (accepted && !marks.size) return;
	const key = await accountKey(db, credential);
	if (accepted) return clearRefusedAccounts(db, owner, [key]);
	const mark = marks.get(key);
	if (!mark) {
		await recordAccountMarks(
			db,
			"refused",
			owner,
			new Map([[key, { since: now }]]),
		);
		return;
	}
	if (
		"userId" in owner ||
		mark.told ||
		Date.parse(now) - Date.parse(mark.since) < CONFIRM_AFTER_MS
	)
		return;
	// Calls run side by side; the one that changes the record tells the owner.
	const told = new Map([[key, { ...mark, told: true as const }]]);
	if (!(await recordAccountMarks(db, "refused", owner, told))) return;
	try {
		await tellOwner(db, credential, key, now);
	} catch (error) {
		await recordAccountMarks(db, "refused", owner, new Map([[key, mark]]));
		throw error;
	}
}

/** The account works, was connected again or is gone. */
export async function clearRefusedAccounts(
	db: DbQueryClient,
	owner: AccountOwner,
	keys: readonly string[],
): Promise<void> {
	if (!keys.length) return;
	const marks = await readAccountMarks(db, "refused", owner);
	const refused = keys.filter((key) => marks.has(key));
	if (!refused.length) return;
	await recordAccountMarks(
		db,
		"refused",
		owner,
		new Map(refused.map((key) => [key, null])),
	);
	if ("userId" in owner || !refused.some((key) => marks.get(key)?.told)) return;
	const open = await db
		.select({ id: workInteractions.id, version: workInteractions.version })
		.from(workInteractions)
		.where(
			and(
				eq(workInteractions.orgId, owner.organizationId),
				// target_type and status keep this on idx_work_interactions_target_status.
				eq(workInteractions.targetType, "user"),
				eq(workInteractions.status, "open"),
				sql`${jsonRead(workInteractions.metadata, ["schema"])} = ${ACCOUNT_REFUSED_SCHEMA}`,
				sql`${jsonRead(workInteractions.metadata, ["account"])} = ANY(${pgTextArray(refused)}::text[])`,
			),
		);
	for (const { id, version } of open)
		await cancelWorkInteraction(db, {
			orgId: owner.organizationId,
			interactionId: id,
			expectedVersion: version,
			actor: system,
			now: new Date().toISOString(),
		});
}

async function tellOwner(
	db: DbQueryClient,
	{
		organizationId,
		providerId,
		connectionInstanceId,
	}: SelectedConnectionCredential,
	account: string,
	now: string,
) {
	const [recipient, context, provider, named] = await Promise.all([
		resolveRecipient(db, organizationId, null),
		resolveWorkContext(db, { organizationId }),
		getConnectionProviderByDescopeAppId(db, providerId),
		connectionInstanceId
			? getConnectionInstance(
					db,
					{ organizationId },
					connectionInstanceId,
					providerId,
				)
			: null,
	]);
	if (!recipient || !context) return;
	const name = provider?.name ?? providerId;
	const refused = named
		? `${name} account “${named.label}”`
		: `${name} account`;
	const link = buildConnectionSetupUrl({
		providerId,
		scope: "tenant",
		connectionInstanceId,
	});
	const step =
		provider?.type === "api_key"
			? `[Replace its key](${link})`
			: `[Connect it again](${link})`;
	await createWorkInteraction(db, {
		id: crypto.randomUUID(),
		orgId: organizationId,
		...context,
		kind: "coordination",
		subject: `${name} no longer accepts the organization's account`,
		prompt: `${name} refused the organization's ${refused} on more than one call. Schedules, tedis and people that use it will keep failing until it is fixed.\n\nWhat to do next: ${step}, or disconnect it under [Connections](/admin/connections) if nobody uses it any more. This item closes by itself after either.`,
		creator: system,
		targetType: "user",
		targetId: recipient,
		metadata: {
			schema: ACCOUNT_REFUSED_SCHEMA,
			account,
			providerId,
			triage: { status: "ok", urgency: "now" },
		},
		now,
	});
}
