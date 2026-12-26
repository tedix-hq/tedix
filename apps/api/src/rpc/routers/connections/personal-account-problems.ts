import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import { ConnectionTokenLookupError } from "@tedix/auth/connection-token-errors";
import { fetchConnectionToken } from "@tedix/auth/connections";
import { listConnectionInstances } from "@tedix/db/queries/connection-instances";
import {
	readPersonalAccountProblems,
	recordPersonalAccountChecks,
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
import { runTokenChecks } from "./token-checks";

type AccountState = ConnectionInventoryRow["accountState"];

/** Save what a check found for named accounts, by account ID. */
export async function saveNamedChecks(
	context: Pick<BaseContext, "db">,
	userId: string,
	checked: ReadonlyMap<string, AccountState>,
) {
	const outcomes = new Map<string, PersonalAccountProblem | null>();
	for (const [id, state] of checked)
		if (state === "present") outcomes.set(id, null);
		// A failed check is no evidence, so that account stays as recorded.
		else if (state === "missing" || state === "expired")
			outcomes.set(id, state);
	try {
		await recordPersonalAccountChecks(context.db, userId, outcomes);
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
 * A request just found that this personal account must be reconnected. Record
 * it, so the person sees it on their next page. Never fails the request.
 */
export async function noteExpiredPersonalAccount(
	context: BaseContext,
	input: {
		userId: string;
		providerId: string;
		connectionInstanceId?: string;
		tokenId?: string;
	},
) {
	try {
		// A named account can share the person's unnamed sign-in.
		const account =
			input.connectionInstanceId ??
			(
				await listConnectionInstances(context.db, { userId: input.userId })
			).find(
				(instance) =>
					instance.providerId === input.providerId &&
					input.tokenId !== undefined &&
					instance.tokenIds.includes(input.tokenId),
			)?.id ??
			input.providerId;
		await recordPersonalAccountChecks(
			context.db,
			input.userId,
			new Map([[account, "expired"]]),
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
): Promise<{ failed: number }> {
	const client = getDescopeManagement(context.env, true);
	const instances = await listConnectionInstances(context.db, { userId });
	const [recorded, problems] = await Promise.all([
		readOrListPersonalConnections(context, client, userId, instances),
		readPersonalAccountProblems(context.db, userId),
	]);
	const instanceIds = new Set(instances.map(({ id }) => id));
	const unnamed = [
		...new Set([...(recorded ?? []), ...(problems?.keys() ?? []), ...alsoAsk]),
	].filter((entry) => !entry.includes(":") && !instanceIds.has(entry));
	const named = instances.filter(({ tokenIds }) => tokenIds.length > 0);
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
	const namedTokenIds = new Set(named.flatMap(({ tokenIds }) => tokenIds));
	await saveChecks(
		context,
		{ userId },
		recorded,
		new Map(
			unnamed.map((appId, index) => {
				const tokenId = results[index]?.token?.id;
				// The sign-in of a named account is recorded with that account.
				return [
					appId,
					tokenId && namedTokenIds.has(tokenId) ? "missing" : state(index),
				];
			}),
		),
		false,
	);
	await saveNamedChecks(
		context,
		userId,
		new Map(named.map(({ id }, index) => [id, state(unnamed.length + index)])),
	);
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
