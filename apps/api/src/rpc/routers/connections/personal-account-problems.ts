import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import type { PermissionProvider } from "@tedix/api-contract/utils/connection-capabilities";
import { ConnectionTokenLookupError } from "@tedix/auth/connection-token-errors";
import { fetchConnectionToken } from "@tedix/auth/connections";
import {
	listConnectionInstances,
	recordSharedAccountChecks,
} from "@tedix/db/queries/connection-instances";
import { noteAccountAnswer } from "@tedix/db/queries/refused-accounts";
import {
	readPersonalAccountOutcomes,
	readPersonalConnections,
	recordPersonalAccountChecks,
	type PersonalAccountOutcome,
	type PersonalAccountProblem,
} from "@tedix/db/queries/personal-connection-records";
import { sleep } from "@tedix/worker-kit/sleep";
import { getDescopeManagement } from "../../../lib/descope-management";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type { BaseContext } from "../../orpc";
import { fetchNamedConnection } from "./connection-candidates";
import { summarizeToken } from "./credential-summary";
import {
	readOrListPersonalConnections,
	saveChecks,
} from "./inventory-default-accounts";
import {
	leftOutPermissions,
	saveLeftOutPermissions,
} from "./left-out-permissions";
import { runTokenChecks } from "./token-checks";

type AccountState = ConnectionInventoryRow["accountState"];

/** Save what a check found for named accounts, by account ID. */
export async function saveNamedChecks(
	context: Pick<BaseContext, "db">,
	owner: { userId: string } | { organizationId: string },
	checked: ReadonlyMap<string, AccountState>,
) {
	const outcomes = new Map<string, PersonalAccountProblem | null>();
	for (const [id, state] of checked)
		if (state === "present") outcomes.set(id, null);
		// A failed check is no evidence, so that account stays as recorded.
		else if (state === "missing" || state === "expired")
			outcomes.set(id, state);
	try {
		if ("userId" in owner)
			await recordPersonalAccountChecks(context.db, owner.userId, outcomes);
		else
			await recordSharedAccountChecks(
				context.db,
				owner.organizationId,
				outcomes,
			);
	} catch (error) {
		logUnsaved(error);
	}
}

function logUnsaved(error: unknown) {
	console.error("[connections] Account problem was not saved", {
		exception: safeExceptionTopology(error),
	});
}

/**
 * A request just found that this unnamed personal account must be reconnected.
 * Record it, so the person sees it on their next page. Never fails the request.
 */
export async function noteExpiredPersonalAccount(
	context: BaseContext,
	input: {
		userId: string;
		providerId: string;
		tokenId?: string;
	},
) {
	try {
		// A named account can share the person's unnamed sign-in.
		const named = (
			await listConnectionInstances(context.db, { userId: input.userId })
		).find(
			(instance) =>
				instance.providerId === input.providerId &&
				input.tokenId !== undefined &&
				instance.tokenIds.includes(input.tokenId),
		);
		await recordPersonalAccountChecks(
			context.db,
			input.userId,
			new Map<string, PersonalAccountOutcome>(
				named
					? [
							[named.id, "expired"],
							[input.providerId, { namedAccountId: named.id }],
						]
					: [[input.providerId, "expired"]],
			),
		);
	} catch (error) {
		logUnsaved(error);
	}
}

/**
 * A request just found that this organization account must be connected again.
 * Record it, so its administrators see it and the owner is told. Never fails
 * the request.
 */
export async function noteExpiredSharedAccount(
	context: Pick<BaseContext, "db">,
	account: {
		organizationId: string;
		providerId: string;
		connectionInstanceId?: string;
	},
) {
	try {
		await noteAccountAnswer(context.db, { ...account, scope: "tenant" }, false);
	} catch (error) {
		logUnsaved(error);
	}
}

/**
 * A request found no unnamed personal sign-in. Beside a connected named account
 * pages cannot tell that from the record, so save it. Never fails the request.
 */
export async function noteMissingPersonalAccount(
	context: BaseContext,
	{
		userId,
		providerId,
		scoped,
	}: { userId: string; providerId: string; scoped: boolean },
) {
	try {
		const instances = await listConnectionInstances(context.db, { userId });
		if (
			!instances.some(
				(row) => row.providerId === providerId && row.tokenIds.length > 0,
			)
		)
			return;
		// A lookup by scope also finds nothing when the sign-in lacks one.
		if (
			scoped &&
			(await fetchConnectionToken(
				getDescopeManagement(context.env, true),
				providerId,
				userId,
			))
		)
			return;
		await saveChecks(
			context,
			{ userId, instances },
			await readPersonalConnections(context.db, userId),
			new Map([[providerId, { state: "missing" }]]),
			false,
		);
	} catch (error) {
		logUnsaved(error);
	}
}

/**
 * Starts one run's lookups at least `intervalMs` apart, and starts no more
 * once the sign-in provider refuses one as too many.
 */
export function pacedLookups(intervalMs: number) {
	let nextAt = 0;
	const lookups = {
		started: 0,
		refused: false,
		async start<T>(lookup: () => Promise<T>): Promise<T> {
			const waitMs = nextAt - Date.now();
			nextAt = Math.max(nextAt, Date.now()) + intervalMs;
			if (waitMs > 0 && !lookups.refused) await sleep(waitMs);
			if (lookups.refused) throw new Error("Lookups stopped for this run");
			lookups.started++;
			try {
				return await lookup();
			} catch (error) {
				if (error instanceof ConnectionTokenLookupError && error.status === 429)
					lookups.refused = true;
				throw error;
			}
		},
	};
	return lookups;
}

/**
 * Check one person's accounts outside a page and record the outcome. The
 * sign-in provider cannot list expired sign-ins, so the first check passes
 * every provider as `alsoAsk`, and later ones the providers that gave no
 * answer. Saved API keys do not expire and are left to the pages that check
 * them. A person whose check was cut short stays due.
 */
export async function checkPersonalAccounts(
	context: BaseContext,
	userId: string,
	alsoAsk: readonly string[],
	checkedAt: string,
	lookups: ReturnType<typeof pacedLookups>,
	/** Providers whose permissions are known; other accounts stay as recorded. */
	providers: ReadonlyMap<string, PermissionProvider> = new Map(),
): Promise<{ failed: number }> {
	const client = getDescopeManagement(context.env, true);
	const instances = await listConnectionInstances(context.db, { userId });
	const [recorded, { problems }] = await Promise.all([
		readOrListPersonalConnections(context, client, userId, instances),
		readPersonalAccountOutcomes(context.db, userId),
	]);
	const instanceIds = new Set(instances.map(({ id }) => id));
	const named = instances.filter(({ tokenIds }) => tokenIds.length > 0);
	const unnamed = [
		...new Set([
			...(recorded ?? []),
			...problems.keys(),
			// Only asking tells whether apps without a chosen account have one.
			...named.map(({ providerId }) => providerId),
			...alsoAsk,
		]),
	].filter((entry) => !entry.includes(":") && !instanceIds.has(entry));
	const results = await runTokenChecks(
		[
			...unnamed.map((appId) => ({
				appId,
				tokenScope: "user" as const,
				fetch: () =>
					lookups.start(() => fetchConnectionToken(client, appId, userId)),
			})),
			...named.map(({ id, providerId }) => ({
				appId: providerId,
				tokenScope: "user" as const,
				fetch: () =>
					lookups.start(() =>
						fetchNamedConnection(
							context,
							{ userId },
							providerId,
							id,
							undefined,
							"inventory",
						),
					),
			})),
		],
		"[connections] Personal account was not checked",
	);
	const state = (index: number): AccountState => {
		const result = results[index];
		return !result || result.failed
			? "unknown"
			: summarizeToken(result.token).state;
	};
	await saveChecks(
		context,
		{ userId, instances },
		recorded,
		new Map(
			unnamed.map((appId, index) => [
				appId,
				{ state: state(index), tokenId: results[index]?.token?.id },
			]),
		),
		false,
	);
	await saveNamedChecks(
		context,
		{ userId },
		new Map(named.map(({ id }, index) => [id, state(unnamed.length + index)])),
	);
	const leftOut = new Map<string, boolean>();
	[
		...unnamed.map((appId) => ({ account: appId, appId })),
		...named.map(({ id, providerId }) => ({ account: id, appId: providerId })),
	].forEach(({ account, appId }, index) => {
		const provider = providers.get(appId);
		if (provider && state(index) === "present")
			leftOut.set(
				account,
				leftOutPermissions(
					provider,
					"user",
					summarizeToken(results[index]?.token ?? null).scopes,
				).length > 0,
			);
	});
	await saveLeftOutPermissions(context, { userId }, leftOut);
	if (!lookups.refused)
		await recordPersonalAccountChecks(context.db, userId, new Map(), {
			checkedAt,
			// Without the person's list, a working sign-in is on no record yet.
			unchecked: unnamed.filter(
				(_, index) => !recorded || results[index]?.failed,
			),
		});
	return { failed: results.filter(({ failed }) => failed).length };
}
