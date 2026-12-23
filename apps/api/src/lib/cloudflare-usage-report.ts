import type { AgentUsage } from "@tedix/api-contract/schemas/billing-agent-usage";
import { aiCreditsForProviderCost } from "@tedix/api-contract/utils/credit-pricing";
import {
	listCloudflareDailyCosts,
	listCloudflareWorkersAiReconciliations,
	sumCloudflareWorkersAiCredits,
} from "@tedix/db/queries/billing/cloudflare-costs";
import { latestCreditFx } from "@tedix/db/queries/billing/platform-cost-margin";
import { waitUntil } from "cloudflare:workers";
import { billableUsageWindow } from "../jobs/cloudflare-billable-usage";
import {
	CloudflareBillableUsageError,
	fetchBillableUsage,
} from "../jobs/cloudflare-billable-usage-api";
import type { BillableUsageRow } from "../jobs/cloudflare-billable-usage-rows";
import {
	estimateCreditBalance,
	readCreditBalance,
	toProviderRows,
} from "./cloudflare-usage-report-projections";
import {
	resolveFleetAuthorityDb,
	type FleetAuthorityEnv,
} from "./fleet-authority";

type CloudflareUsage = NonNullable<AgentUsage["cloudflare"]>;
type BillingEnv = FleetAuthorityEnv & {
	CF_ACCOUNT_ID?: string;
	CF_BILLING_TOKEN?: string;
};

const DAY_MS = 86_400_000;
// The billable-usage API often takes over 3 s; the daily cron snapshot covers
// a slow refresh, so a live read must not hold the usage request longer.
const LIVE_FETCH_TIMEOUT_MS = 2_000;
// A slow billable-usage read keeps running after the request stops waiting and
// fills the colo cache, so the next usage read gets it without the wait.
const REFRESH_TIMEOUT_MS = 30_000;
const REFRESH_TTL_SECONDS = 10 * 60;

function usageCacheKey(
	accountId: string,
	window: { from: string; to: string },
) {
	return new Request(
		`https://cloudflare-usage.invalid/${encodeURIComponent(accountId)}/${window.from}/${window.to}`,
	);
}

async function cachedUsage(key: Request) {
	if (typeof caches === "undefined" || !caches.default) return undefined;
	try {
		const hit = await caches.default.match(key);
		return hit ? await hit.json<BillableUsageRow[]>() : undefined;
	} catch {
		return undefined;
	}
}

async function refreshUsage(
	accountId: string,
	token: string,
	window: { from: string; to: string },
	key: Request,
) {
	try {
		const rows = await fetchBillableUsage(
			{ CF_ACCOUNT_ID: accountId, CF_BILLING_TOKEN: token },
			window,
			AbortSignal.timeout(REFRESH_TIMEOUT_MS),
		);
		if (typeof caches !== "undefined" && caches.default)
			await caches.default
				.put(
					key,
					new Response(JSON.stringify(rows), {
						headers: {
							"Content-Type": "application/json",
							"Cache-Control": `public, max-age=${REFRESH_TTL_SECONDS}`,
						},
					}),
				)
				.catch(() => undefined);
		return rows;
	} catch (error) {
		// No message: error messages carry the account id.
		const usageError =
			error instanceof CloudflareBillableUsageError ? error : undefined;
		console.warn("Cloudflare usage refresh failed", {
			errorClass: error instanceof Error ? error.name : typeof error,
			status: usageError?.status,
			reason: usageError?.reason,
			apiCodes: usageError?.apiCodes,
		});
		return null;
	}
}

async function readFreshUsage(
	accountId: string,
	token: string | undefined,
	now: Date,
) {
	if (!token?.trim()) return { rows: [], failed: false };
	const window = billableUsageWindow(now);
	const key = usageCacheKey(accountId, window);
	const cached = await cachedUsage(key);
	if (cached) return { rows: toProviderRows(cached), failed: false };

	const refresh = refreshUsage(accountId, token, window, key);
	waitUntil(refresh);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const rows = await Promise.race([
		refresh,
		new Promise<"pending">((resolve) => {
			timer = setTimeout(() => resolve("pending"), LIVE_FETCH_TIMEOUT_MS);
		}),
	]);
	clearTimeout(timer);
	// Still pending is not a failure: stored snapshots cover the request and
	// the cached refresh covers the next one.
	if (rows === "pending") return { rows: [], failed: false };
	return rows
		? { rows: toProviderRows(rows), failed: false }
		: { rows: [], failed: true };
}

export async function readCloudflareUsageReport(
	env: BillingEnv,
	window: { from: string; to: string },
	// The caller's limit on concurrent reads of the request's database scope.
	limit: <T>(read: () => Promise<T>) => Promise<T> = (read) => read(),
): Promise<AgentUsage["cloudflare"]> {
	const accountId = env.CF_ACCOUNT_ID?.trim();
	if (!accountId) return undefined;
	const db = resolveFleetAuthorityDb(env);
	const from = window.from.slice(0, 10);
	const until = window.to.slice(0, 10);
	const midnight = Date.parse(until);
	const yesterday = new Date(midnight - DAY_MS).toISOString().slice(0, 10);
	const pastWeek = new Date(midnight - 7 * DAY_MS).toISOString().slice(0, 10);
	const readFrom = from < pastWeek ? from : pastWeek;
	const [stored, receipts, balance, fx, freshUsage, liveCredits] =
		await Promise.all([
			limit(() => listCloudflareDailyCosts(db, readFrom, yesterday, accountId)),
			limit(() =>
				listCloudflareWorkersAiReconciliations(db, { accountId, from, until }),
			),
			readCreditBalance(accountId, env.CF_BILLING_TOKEN),
			limit(() => latestCreditFx(db)),
			readFreshUsage(accountId, env.CF_BILLING_TOKEN, new Date(window.to)),
			limit(() =>
				sumCloudflareWorkersAiCredits(
					db,
					`${from}T00:00:00.000Z`,
					`${until}T00:00:00.000Z`,
				),
			),
		]);

	const fresh = freshUsage.rows;
	const freshDays = Map.groupBy(fresh, (row) => row.day);
	const storedDays = Map.groupBy(stored, (row) => row.day);
	const requestedAt = Date.parse(window.to);

	const rows: CloudflareUsage["rows"] = [];
	const incompleteDays: string[] = [];
	let recentCost = 0;
	let recentComplete = true;
	for (let start = Date.parse(readFrom); start < midnight; start += DAY_MS) {
		const day = new Date(start).toISOString().slice(0, 10);
		const live = freshDays.get(day);
		const snapshot = storedDays.get(day) ?? [];
		const costs = live ?? snapshot;
		const total = costs.reduce((sum, row) => sum + row.costMicros, 0);
		const fetchedAt = live
			? requestedAt
			: Math.min(...snapshot.map((row) => Date.parse(row.fetchedAt)));
		// Cloudflare can publish zero before the prior day's charges arrive.
		// A zero-only snapshot needs a refresh at least one full day after close.
		const complete =
			costs.length > 0 &&
			fetchedAt >= start + DAY_MS &&
			(costs.some((row) => row.costMicros !== 0) ||
				fetchedAt >= start + 2 * DAY_MS);
		if (day >= pastWeek) {
			recentComplete &&= complete;
			if (complete) recentCost += total;
		}
		if (day < from) continue;
		if (complete) {
			rows.push(
				...costs.map(({ day, service, costMicros }) => ({
					day,
					service,
					costMicros,
				})),
			);
		} else {
			incompleteDays.push(day);
		}
	}

	let workersAi: CloudflareUsage["workersAi"] = null;
	const aiRows = [
		...fresh.filter(
			(row) =>
				row.day >= from && row.day < until && row.family === "workers ai",
		),
		...receipts
			.filter((row) => !freshDays.has(row.periodStart.slice(0, 10)))
			.map(({ providerCostMicros, metadata }) => ({
				costMicros: providerCostMicros,
				neurons: typeof metadata.neurons === "number" ? metadata.neurons : null,
			})),
	];

	if (incompleteDays.length === 0 && aiRows.length > 0) {
		const billedMicros = aiRows.reduce((sum, row) => sum + row.costMicros, 0);
		const neurons = aiRows.reduce<number | null>(
			(sum, row) => (row.neurons === null ? sum : (sum ?? 0) + row.neurons),
			null,
		);
		if (billedMicros >= 0) {
			workersAi = {
				billedMicros,
				chargedCredits: liveCredits,
				neurons,
				expectedCredits: fx
					? aiCreditsForProviderCost(billedMicros, fx.microUsdPerEur)
					: null,
			};
		}
	}

	return {
		rows,
		incompleteDays,
		balance: balance
			? {
					remainingCents: balance.remainingCents,
					originalCents: balance.originalCents,
					estimatedRemainingCents: estimateCreditBalance(balance, fresh, until),
				}
			: null,
		recentDailyCostMicros: recentComplete ? recentCost / 7 : null,
		workersAi,
		...(freshUsage.failed && { refreshFailed: true }),
	};
}
