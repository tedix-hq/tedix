/**
 * Scheduled refresh of provider credit pool balances.
 *
 * Clef holds every route of a credit pool whose balance is a day old
 * (`creditBalanceConstraint`). For due Bedrock and operator-bound Azure
 * pools, read vendor credits and spend, then append a runner policy
 * revision that changes only `creditPool.balance`.
 *
 * Boundaries:
 *  - The read-only Bedrock meter key reads AWS; nothing here spends or edits
 *    a budget, an amount, an expiry or any other policy field.
 *  - The Bedrock balance is stamped at the meter's coverage horizon, so pacing counts
 *    every later call from the meter exactly as before.
 *  - AWS updates its credit estimate daily from billing data that trails
 *    usage. Spend the meter recorded in the `AWS_CREDIT_LAG_MS` before the
 *    horizon is subtracted again, so a lagging estimate never adds headroom.
 *  - Window spend is the larger of the meter's ledger and Cost Explorer.
 *  - A failed read keeps the last balance. Usage → Limits then shows the pool
 *    as stale once it is a day old, and the cron path records the failure.
 *  - Each revision patches the latest policy under its revision number; a
 *    concurrent edit makes the append lose and the job re-reads, so edits are
 *    never overwritten. A newer balance, such as an owner's, is kept.
 */

import type { ProviderCreditPool } from "@tedix/api-contract/schemas/runner-providers";
import {
	organizationRunnerPolicySchema,
	type RunnerProviders,
} from "@tedix/api-contract/schemas/runner-policy";
import { creditBudgetWindow } from "@tedix/api-contract/utils/credit-pool-pacing";
import { routeCreditPoolId } from "@tedix/api-contract/utils/runner-provider-resolution";
import { sumRoutingSpendSince } from "@tedix/db/queries/work-items/routing-outcome-summaries";
import {
	azureCreditProfiles,
	readAzureCredits,
} from "../lib/azure-credit-usage";
import type { DbClient } from "@tedix/db/client";
import {
	appendRunnerPolicyRevision,
	listCurrentProviderPolicies,
	listRunnerPolicyRevisions,
} from "@tedix/db/queries/runner-policy";
import {
	createAwsBedrockUsageReader,
	type BedrockUsageReader,
} from "../lib/aws-bedrock-usage";
import {
	bedrockMeterCredentials,
	type BedrockMeterCredentialsEnv,
} from "../lib/bedrock-meter-config";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { readBedrockCreditBalance } from "./bedrock-credit-balance";
import {
	type Balance,
	type BalanceRead,
	type CreditRefreshCounts,
	CREDIT_REFRESH_AFTER_MS,
	ceilCents,
	floorCents,
	iso,
} from "./provider-credit-balance";

const JOB_ACTOR = "provider-credit-refresh";
const MAX_APPEND_ATTEMPTS = 3;

function duePools(
	providers: RunnerProviders | undefined,
	nowMs: number,
	azureProviderId?: string,
) {
	return Object.entries(providers ?? {}).filter(([id, provider]) => {
		const pool = provider.creditPool;
		return (
			provider.enabled &&
			pool !== undefined &&
			Date.parse(pool.expiresAt) > nowMs &&
			(azureProviderId !== undefined
				? id === azureProviderId && !pool.awsAccountId
				: !pool.balance ||
					nowMs - Date.parse(pool.balance.asOf) >= CREDIT_REFRESH_AFTER_MS)
		);
	});
}

async function readAzureBalance(
	db: DbClient,
	profiles: ReturnType<typeof azureCreditProfiles>,
	organizationId: string,
	providers: RunnerProviders,
	id: string,
	pool: ProviderCreditPool,
	nowMs: number,
): Promise<BalanceRead | null> {
	if (!profiles) return { failure: "invalid Azure billing configuration" };
	const profile = profiles.find(
		(p) => p.organizationId === organizationId && p.providerId === id,
	);
	if (!profile) return null;
	if (
		profile.originalUsd !== pool.originalUsd ||
		Date.parse(profile.expiresAt) !== Date.parse(pool.expiresAt)
	)
		return { failure: "Azure billing binding does not match the pool" };
	const { start } = creditBudgetWindow(pool.budget?.period ?? "day", nowMs);
	const asOf = iso(nowMs);
	const { remaining, spent } = await readAzureCredits(
		profile,
		iso(start),
		asOf,
	);
	// Azure billing can lag. Never restore headroom already consumed by Work
	// when advancing the timestamp from which pacing counts subsequent spend.
	const prior = pool.balance;
	const since = prior ? Date.parse(prior.asOf) : start;
	let ceiling = prior?.remainingUsd ?? pool.originalUsd;
	let floor = prior && since >= start ? (prior.windowSpentUsd ?? 0) : 0;
	for (const row of await sumRoutingSpendSince(db, {
		orgId: organizationId,
		since: iso(since),
		until: asOf,
		windowStart: iso(start),
	})) {
		if (routeCreditPoolId(providers, row) !== id) continue;
		ceiling -= Math.max(0, row.costUsd);
		floor += Math.max(0, row.windowUsd);
	}
	return {
		balance: {
			asOf,
			remainingUsd: floorCents(Math.max(0, Math.min(remaining, ceiling))),
			windowSpentUsd: ceilCents(Math.max(spent, floor)),
			reportedSpentUsd: ceilCents(spent),
		},
	};
}

export async function refreshAzurePool(
	db: DbClient,
	env: {
		AZURE_CREDIT_PROFILES?: string;
		AZURE_BILLING_OIDC?: { getToken(): Promise<string> };
	},
	organizationId: string,
	providerId: string,
	updatedBy: string,
	now: Date,
) {
	const profiles = azureCreditProfiles(
		env.AZURE_CREDIT_PROFILES,
		env.AZURE_BILLING_OIDC,
	);
	const result = await refreshOrganization(
		db,
		null,
		profiles,
		organizationId,
		now,
		{ providerId, updatedBy },
	);
	return { refreshed: result.refreshed === 1 };
}

async function refreshOrganization(
	db: DbClient,
	reader: BedrockUsageReader | null,
	profiles: ReturnType<typeof azureCreditProfiles>,
	organizationId: string,
	now: Date,
	manual?: { providerId: string; updatedBy: string },
): Promise<CreditRefreshCounts> {
	const nowMs = now.getTime();
	let conflicts = 0;
	for (let attempt = 0; attempt < MAX_APPEND_ATTEMPTS; attempt++) {
		const [current] = await listRunnerPolicyRevisions(db, organizationId, 1);
		const providers = current?.policy.providers;
		const due = duePools(providers, nowMs, manual?.providerId);
		if (!current || !providers || due.length === 0)
			return { refreshed: 0, failed: 0, conflicts, unsupported: 0 };
		const balances = new Map<string, Balance>();
		let failed = 0;
		let unsupported = 0;
		for (const [id, provider] of due) {
			const pool = provider.creditPool!;
			let read: BalanceRead | null;
			try {
				read = !pool.awsAccountId
					? await readAzureBalance(
							db,
							profiles,
							organizationId,
							providers,
							id,
							pool,
							nowMs,
						)
					: reader
						? await readBedrockCreditBalance(db, reader, {
								organizationId,
								accountId: pool.awsAccountId,
								pool,
								nowMs,
							})
						: { failure: "the read-only AWS meter key is not configured" };
			} catch (error) {
				read = {
					failure: "the credit balance read threw",
					exception: safeExceptionTopology(error),
				};
			}
			if (!read) {
				unsupported++;
				continue;
			}
			if ("balance" in read) {
				balances.set(id, read.balance);
				continue;
			}
			failed++;
			console.warn(
				JSON.stringify({
					event: "provider_credit_refresh.failed",
					organizationId,
					provider: id,
					reason: read.failure,
					...(read.exception ? { exception: read.exception } : {}),
					balanceAsOf: pool.balance?.asOf ?? null,
				}),
			);
		}
		if (balances.size === 0)
			return { refreshed: 0, failed, conflicts, unsupported };

		const nextProviders: RunnerProviders = { ...providers };
		for (const [id, balance] of balances) {
			const provider = providers[id]!;
			nextProviders[id] = {
				...provider,
				creditPool: { ...provider.creditPool!, balance },
			};
		}
		const policy = { ...current.policy, providers: nextProviders };
		const parsed = organizationRunnerPolicySchema.safeParse(policy);
		if (!parsed.success) {
			console.warn(
				JSON.stringify({
					event: "provider_credit_refresh.invalid",
					organizationId,
					issues: parsed.error.issues.map((issue) => issue.message),
				}),
			);
			return {
				refreshed: 0,
				failed: failed + balances.size,
				conflicts,
				unsupported,
			};
		}
		const reason = [...balances]
			.map(
				([id, balance]) =>
					`${providers[id]!.name} credits: $${balance.remainingUsd} left` +
					(balance.windowSpentUsd === undefined
						? ""
						: `, $${balance.windowSpentUsd} ${balance.reportedSpentUsd === undefined ? "spent" : `counted against the budget (provider reported $${balance.reportedSpentUsd})`} this UTC ${providers[id]!.creditPool?.budget?.period ?? "day"}`) +
					` as of ${balance.asOf}`,
			)
			.join("; ");
		// Store the policy as read, changing only the balances.
		const saved = await appendRunnerPolicyRevision(db, {
			organizationId,
			expectedRevision: current.revision,
			policy,
			updatedAt: now.toISOString(),
			updatedBy: manual?.updatedBy ?? JOB_ACTOR,
			reason: `Refreshed from provider billing. ${reason}`.slice(0, 2_000),
		});
		if (saved) {
			console.log(
				JSON.stringify({
					event: "provider_credit_refresh.revision",
					organizationId,
					revision: saved.revision,
					providers: [...balances.keys()],
				}),
			);
			return { refreshed: balances.size, failed, conflicts, unsupported };
		}
		conflicts++;
	}
	console.warn(
		JSON.stringify({
			event: "provider_credit_refresh.conflict",
			organizationId,
		}),
	);
	return { refreshed: 0, failed: 1, conflicts, unsupported: 0 };
}

/** One pass over every organization whose policy has a credit pool due. */
export async function refreshProviderCreditBalances(
	db: DbClient,
	env: BedrockMeterCredentialsEnv & {
		CORE_STORE?: string;
		AZURE_CREDIT_PROFILES?: string;
		AZURE_BILLING_OIDC?: { getToken(): Promise<string> };
	},
	now: Date,
	options: { reader?: BedrockUsageReader | null } = {},
): Promise<CreditRefreshCounts> {
	const counts: CreditRefreshCounts = {
		refreshed: 0,
		failed: 0,
		conflicts: 0,
		unsupported: 0,
	};
	// Provider settings are only persisted in the Postgres runner policy.

	let reader = options.reader;
	if (reader === undefined) {
		const credentials = bedrockMeterCredentials(env);
		reader = credentials ? createAwsBedrockUsageReader(credentials) : null;
	}
	const profiles = azureCreditProfiles(
		env.AZURE_CREDIT_PROFILES,
		env.AZURE_BILLING_OIDC,
	);
	for (const { organizationId, providers } of await listCurrentProviderPolicies(
		db,
	)) {
		if (duePools(providers ?? undefined, now.getTime()).length === 0) continue;
		try {
			const result = await refreshOrganization(
				db,
				reader,
				profiles,
				organizationId,
				now,
			);
			counts.refreshed += result.refreshed;
			counts.failed += result.failed;
			counts.conflicts += result.conflicts;
			counts.unsupported += result.unsupported;
		} catch (error) {
			counts.failed++;
			console.error(
				JSON.stringify({
					event: "provider_credit_refresh.org_failed",
					organizationId,
					exception: safeExceptionTopology(error),
				}),
			);
		}
	}
	// The failed cron receipt is the staleness signal; balances are untouched.
	if (counts.failed > 0)
		throw new Error(
			`Credit balance refresh failed for ${counts.failed} pool(s); last balances kept`,
		);
	return counts;
}
