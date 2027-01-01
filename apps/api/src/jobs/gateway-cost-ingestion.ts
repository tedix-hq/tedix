/**
 * AI Gateway log → tedi_call_costs ingestion job.
 *
 * Cost ledger source of truth is now the Cloudflare AI Gateway Logs REST API,
 * not runtime-side instrumentation. Every 15 minutes this pages the
 * active account gateway(s) forward from a persisted cursor and writes one
 * `tedi_call_costs` row per gateway log row.
 *
 * Includes the `default` gateway even though it currently carries managed
 * AI Search/catalog embeddings. Those rows are real platform cost and must be
 * visible as unattributed rather than disappearing from the ledger.
 *
 * Cost basis:
 *  - `workers-ai` rows: the gateway's own `cost` field is Cloudflare's
 *    authoritative wholesale charge — used as-is.
 *  - Azure OpenAI and AWS Bedrock BYOK: the upstream provider bills the call,
 *    so cost is recomputed from token counts via the
 *    governed event-time rates joined through immutable execution evidence.
 *  - A request the provider rejected with no usage costs zero (Azure bills no
 *    4xx; Workers AI reports its own charge). A stream whose usage the Gateway
 *    lost is priced with the usage the ended call reported to its credit hold.
 *    Rows still without a price remain held usage evidence.
 */

import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { decodeAiGatewayAttribution } from "@tedix/api-contract/schemas/ai-gateway-attribution";
import {
	bedrockDeploymentScope,
	bedrockExecutionRegion,
} from "@tedix/api-contract/schemas/bedrock-normalization";
import {
	autoRoutedPricingIdentity,
	MAX_PROVIDER_EXECUTION_SEND_WINDOW_MS,
	readProviderExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import { modelsDevModelIdForApiKey } from "@tedix/api-contract/utils/models-dev";
import {
	azureKeyResource,
	providerKeyId,
} from "@tedix/api-contract/utils/runner-providers";
import type { WalletReportedUsage } from "@tedix/api-contract/schemas/billing-wallet";
import type { DbClient } from "@tedix/db/client";
import {
	getGatewayLogIngestionCursor,
	advanceGatewayLogIngestionCursor,
} from "@tedix/db/queries/gateway-log-ingestion";
import {
	getExistingGatewayLogIds,
	insertCallCosts,
} from "@tedix/db/queries/tedi-usage";
import type { NewTediCallCost } from "@tedix/db/schema/tedi-usage";
import { getGatewayCostExecutionsByIds } from "@tedix/db/queries/provider-executions";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import { listVoiceProviderUsageByGatewayLogIds } from "@tedix/db/queries/billing/provider-usage";
import { createProviderUsagePricer } from "../services/provider-model-pricing";
import { estimateModelsDevCost } from "../services/models-dev-catalog";
import { adoptSharedSealedLogPartitions } from "../services/shared-sealed-log-partitions";
import type { FleetAuthorityEnv } from "../lib/fleet-authority";
import { boundWalletRpc } from "../lib/wallet-rpc";
import {
	callCostAnalyticsEvent,
	type CallCostAnalyticsEvent,
} from "@tedix/api-contract/schemas/call-cost-analytics";
import { emitCallCostDataPoints } from "../lib/analytics-engine-call-costs";
import {
	demoteUnknownAttribution,
	loadKnownAttribution,
} from "./gateway-cost-attribution";
import { matchesAuthenticatedGatewayExecution } from "./gateway-execution-match";
import {
	fetchLogsPage,
	PER_PAGE,
	type AiGatewayLogRow,
	type AiGatewayLogsResponse,
} from "./gateway-log-client";
import {
	lostStreamUsage,
	mapRowToCallCost,
	normalizeGatewayTokenUsage,
	opensLiveVoiceSession,
	pricingUsage,
	workersAiVoiceUsageKind,
} from "./gateway-provider-call-cost";
import { settleReceiptCosts } from "./gateway-receipt-costs";

type GatewayId = string;

/** Cap per gateway per tick (2000 rows) so one cron invocation stays bounded. */
const MAX_PAGES_PER_RUN = 40;
/**
 * The recent pass rereads this much: a call is sent within ten minutes of its
 * admission, and its log can appear out of order while a long reply ends.
 */
const RECENT_WINDOW_MS = 20 * 60 * 1000;
/** A log's token counts get this long to arrive before they count as lost. */
const LOST_USAGE_GRACE_MS = 60 * 1000;
/** Bounded first-run backfill window — NOT a full historical backfill. */
const INITIAL_BACKFILL_MS = 24 * 60 * 60 * 1000;

interface GatewayCostIngestionEnv extends FleetAuthorityEnv {
	WALLET?: DurableObjectNamespace;
	MCP_SERVICE?: unknown;
	TEDIX_BILLING_SETTLEMENT_MODE?: string;
	EMAIL?: SendEmail;
	HEALTH_ALERT_EMAIL?: string;
	HEALTH_ALERT_WEBHOOK?: string;
	CF_ACCOUNT_ID: string;
	AI_GATEWAY_LLM_ID: string;
	/** Tedix's own Bedrock account; its rates price organizations' own Bedrock keys. */
	AWS_BEDROCK_ACCOUNT_ID?: string;
	/**
	 * The AI-Gateway-scoped credential (`CLOUDFLARE_AI_GATEWAY_API_TOKEN` in the
	 * secret provider).
	 *
	 * Cloudflare rejects `CF_ANALYTICS_TOKEN` for the AI Gateway REST API (error
	 * 9106 "Authentication failed"). `CF_AI_GATEWAY_TOKEN` is the correct,
	 * least-privilege credential: it is the same token already used for
	 * `cf-aig-authorization` on the inference path, and it works for both the
	 * logs REST API and gateway
	 * inference. It is already declared in `wrangler.jsonc` `secrets.required`
	 * for every environment.
	 */
	CF_AI_GATEWAY_TOKEN: string;
	/** Holds the sealed logs partition ranges API isolates share. */
	IDENTITY_ROUTING_KV?: KVNamespace;
	/** Analytics Engine sink for the call-cost mirror datapoints. */
	D1_REQUESTS?: AnalyticsEngineDataset;
	STRIPE_SECRET_KEY?: string;
	STRIPE_TEST_SECRET_KEY?: string;
	STRIPE_WEBHOOK_SECRET?: string;
	STRIPE_TEST_WEBHOOK_SECRET?: string;
	STRIPE_BILLING_PORTAL_CONFIGURATION_ID?: string;
	STRIPE_TEST_BILLING_PORTAL_CONFIGURATION_ID?: string;
	TEDIX_STRIPE_MODE?: string;
	ENVIRONMENT?: string;
}

export interface GatewayIngestionResult {
	gatewayId: GatewayId;
	ingested: number;
	skipped: number;
	/** Another tick advanced this gateway first; this is not a provider failure. */
	contended?: boolean;
	/** Holds for calls confirmed to have ended without a charge. */
	unchargedHolds: Array<{ organizationId: string; holdId: string }>;
	/**
	 * The fetch error that ended this gateway's page loop, if any.
	 *
	 * Without this, a total failure and a genuinely-quiet tick are the same
	 * observable: `ingested=0 skipped=0`, while `tedi_call_costs` stays empty
	 * and cost reads report zero. The scheduled handler logs this via
	 * console.error (log errors in every environment), so a broken pipeline is
	 * visible in `wrangler tail` instead of hiding behind a zero.
	 */
	failure: string | null;
}

/**
 * The usage ended calls reported to their credit holds, by hold id. A hold
 * nobody reported, or a wallet that does not answer, leaves the usage unknown.
 */
async function readReportedUsage(
	env: GatewayCostIngestionEnv,
	calls: { organizationId: string; billingReservationId: string | null }[],
): Promise<Map<string, WalletReportedUsage>> {
	const holds = new Map<string, string[]>();
	for (const { organizationId, billingReservationId } of calls)
		if (billingReservationId)
			holds.set(organizationId, [
				...(holds.get(organizationId) ?? []),
				billingReservationId,
			]);
	const wallet = holds.size ? boundWalletRpc(env) : undefined;
	if (!wallet) return new Map();
	const reports = await Promise.all(
		[...holds].map(([organizationId, holdIds]) =>
			wallet
				.wallet(organizationId, "reported-usage", { holdIds })
				.catch((error: unknown) => {
					console.warn("[gateway-cost-ingestion] reported usage unavailable", {
						exception: safeExceptionTopology(error),
					});
					return {};
				}),
		),
	);
	return new Map(
		reports.flatMap((report) =>
			Object.entries(report as Record<string, WalletReportedUsage>),
		),
	);
}

async function getCursor(db: DbClient, gatewayId: GatewayId) {
	return getGatewayLogIngestionCursor(db, gatewayId);
}

async function advanceCursor(
	db: DbClient,
	gatewayId: GatewayId,
	expected: { lastLogCreatedAt: string; lastLogId: string } | null,
	lastLogCreatedAt: string,
	lastLogId: string,
): Promise<boolean> {
	return advanceGatewayLogIngestionCursor(db, {
		gatewayId,
		expected,
		lastLogCreatedAt,
		lastLogId,
		updatedAt: new Date().toISOString(),
	});
}

async function ingestGateway(
	db: DbClient,
	env: GatewayCostIngestionEnv,
	gatewayId: GatewayId,
	maxPages: number,
	priceUsage: ReturnType<typeof createProviderUsagePricer>,
	analytics: CallCostAnalyticsEvent[],
	recentSinceIso?: string,
): Promise<GatewayIngestionResult> {
	// The recent pass never moves the cursor: it only records ended calls that
	// hold credits sooner, and the cursor pass still visits every log.
	const recent = recentSinceIso !== undefined;
	const cursor = recent ? null : await getCursor(db, gatewayId);
	let expectedCursor = cursor
		? { lastLogCreatedAt: cursor.lastLogCreatedAt, lastLogId: cursor.lastLogId }
		: null;
	let sinceIso = cursor?.lastLogCreatedAt ?? "";
	// The provider sorts by created_at only. A saved ID is not a secondary
	// ordering key, and older cursors may already point inside a timestamp tie.
	// Replay that entire millisecond; gateway_log_id makes writes idempotent.
	if (cursor && Number.isFinite(Date.parse(sinceIso))) {
		sinceIso = new Date(Date.parse(sinceIso) - 1).toISOString();
	}
	if (!cursor) {
		sinceIso =
			recentSinceIso ??
			new Date(Date.now() - INITIAL_BACKFILL_MS).toISOString();
	}
	const unchargedHolds: GatewayIngestionResult["unchargedHolds"] = [];

	let ingested = 0;
	let skipped = 0;
	let closedCreatedAt = cursor?.lastLogCreatedAt ?? sinceIso;
	let closedLogId = cursor?.lastLogId ?? "";
	let pendingLastRow: AiGatewayLogRow | undefined;
	let deferredUsageAt: string | undefined;
	const now = Date.now();
	let failure: string | null = null;
	let contended = false;

	const pages: AiGatewayLogsResponse[] = [];
	for (let page = 1; page <= maxPages; page++) {
		let body: AiGatewayLogsResponse;
		try {
			body = await fetchLogsPage(env, gatewayId, page, sinceIso);
		} catch (error) {
			// Surfaced on the result (see GatewayIngestionResult.failure) so a
			// persistent auth/network failure cannot masquerade as "nothing new".
			failure = error instanceof Error ? error.message : String(error);
			console.error(
				`[gateway-cost-ingestion] ${gatewayId} page ${page} fetch FAILED — retaining previously fetched pages`,
				{ exception: safeExceptionTopology(error) },
			);
			break;
		}

		pages.push(body);
		if ((body.result?.length ?? 0) < PER_PAGE) break;
	}
	// The cursor's own millisecond is replayed every tick. A quiet gateway replays
	// the same old log for weeks, and an execution no store holds would search
	// every logs partition each time. A recorded log needs no execution.
	const replayedIds = pages.flatMap(({ result }) =>
		(result ?? [])
			.filter(
				(row) =>
					recent ||
					(cursor !== null && row.created_at <= cursor.lastLogCreatedAt),
			)
			.map((row) => row.id),
	);
	const recordedIds = new Set(
		replayedIds.length
			? await getExistingGatewayLogIds(db, gatewayId, replayedIds)
			: [],
	);
	const executionIds: string[] = [];
	let earliestLog = Infinity;
	let latestLog = -Infinity;
	for (const { result } of pages) {
		for (const row of result ?? []) {
			if (
				recordedIds.has(row.id) ||
				row.model === "typesafe/jev" ||
				["web-search", "ceramic", "exa", "linkup"].includes(row.provider)
			)
				continue;
			const id = decodeAiGatewayAttribution(
				row.metadata?.attribution,
			)?.executionId;
			const time = Date.parse(row.created_at);
			if (!id || !Number.isFinite(time)) continue;
			executionIds.push(id);
			earliestLog = Math.min(earliestLog, time);
			latestLog = Math.max(latestLog, time);
		}
	}
	const shareSealedLogPartitions = executionIds.length
		? await adoptSharedSealedLogPartitions(env)
		: undefined;
	// Partitions track authorizedAt, which can precede the log by the full send window.
	const executions = executionIds.length
		? await getGatewayCostExecutionsByIds(db, executionIds, {
				from: new Date(
					earliestLog - MAX_PROVIDER_EXECUTION_SEND_WINDOW_MS,
				).toISOString(),
				to: new Date(latestLog).toISOString(),
			})
		: [];
	await shareSealedLogPartitions?.();
	const executionMap = new Map(
		executions.map((execution) => [execution.id, execution]),
	);
	const azureKeys = new Map<
		string,
		Awaited<ReturnType<typeof getOrganizationProviders>>
	>();
	for (const [index, body] of pages.entries()) {
		const page = index + 1;
		const rows = body.result ?? [];
		// A short page closes its final timestamp. A full page does not: more
		// rows with that timestamp may be on the following page, in any ID order.
		const lastTimestamp = rows.at(-1)?.created_at;
		const closedWithinPage =
			rows.length < PER_PAGE
				? rows.at(-1)
				: [...rows].reverse().find((row) => row.created_at !== lastTimestamp);
		const previousPageClosed =
			pendingLastRow &&
			(!rows[0] || pendingLastRow.created_at < rows[0].created_at)
				? pendingLastRow
				: undefined;
		const closedRow =
			closedWithinPage &&
			(!previousPageClosed ||
				closedWithinPage.created_at >= previousPageClosed.created_at)
				? closedWithinPage
				: previousPageClosed;
		// Jev has a canonical provider-response receipt keyed by execution ID.
		// Its metadata-only Gateway log is for cost observation, not another
		// tedi_call_costs row: no caller attribution is sent to the Gateway.
		// Keep the original page for cursor advancement and pagination.
		// Native search logs cannot carry run/tedi attribution. The call-time
		// receipt owns usage, even when it has no log id; a time-only match
		// could assign another concurrent search's charge to it.
		const searchRows = rows.filter((row) =>
			["web-search", "ceramic", "exa", "linkup"].includes(row.provider),
		);
		if (!recent) await settleReceiptCosts(db, gatewayId, searchRows, []);
		const searchIds = new Set(searchRows.map((row) => row.id));
		const costRows = rows.filter(
			(row) =>
				row.model !== "typesafe/jev" &&
				!opensLiveVoiceSession(row) &&
				!searchIds.has(row.id) &&
				!(recent && recordedIds.has(row.id)),
		);
		const reportedUsage = await readReportedUsage(
			env,
			costRows.flatMap((row) => {
				if (!lostStreamUsage(row)) return [];
				const id = decodeAiGatewayAttribution(
					row.metadata?.attribution,
				)?.executionId;
				return (id && executionMap.get(id)) || [];
			}),
		);
		const unpricedVoiceLogIds = costRows.flatMap((row) =>
			row.provider === "workers-ai" &&
			(row.cost === null || !Number.isFinite(row.cost)) &&
			workersAiVoiceUsageKind(row.model) !== null
				? [row.id]
				: [],
		);
		const voiceUsageByLogId = new Map<
			string,
			{
				organizationId: string | null;
				tediId: string | null;
				usageKind: "voice_stt" | "voice_tts";
				unit: "seconds" | "characters" | "units";
				quantity: number;
				providerCostMicros: number;
				rateCardVersion: string | null;
			}
		>();
		if (unpricedVoiceLogIds.length > 0) {
			try {
				const settledVoice = await listVoiceProviderUsageByGatewayLogIds(
					db,
					unpricedVoiceLogIds,
				);
				for (const item of settledVoice) {
					if (
						(item.usageKind !== "voice_stt" &&
							item.usageKind !== "voice_tts") ||
						!["seconds", "characters", "units"].includes(item.unit)
					) {
						continue;
					}
					voiceUsageByLogId.set(item.gatewayLogId, {
						organizationId: item.organizationId,
						tediId: item.tediId,
						usageKind: item.usageKind,
						unit: item.unit as "seconds" | "characters" | "units",
						quantity: item.quantity,
						providerCostMicros: item.providerCostMicros,
						rateCardVersion:
							typeof item.metadata.rateCardVersion === "string"
								? item.metadata.rateCardVersion
								: null,
					});
				}
			} catch {
				// Optional voice usage reconciliation must not stall page ingestion.
			}
		}
		const reasoningByLogId = new Map<string, number>();
		const toInsert: NewTediCallCost[] = [];
		for (const row of costRows) {
			const normalizedTokens = normalizeGatewayTokenUsage(row);
			if (normalizedTokens.reasoningTokens !== null) {
				reasoningByLogId.set(row.id, normalizedTokens.reasoningTokens);
			}
			const id = decodeAiGatewayAttribution(
				row.metadata?.attribution,
			)?.executionId;
			const candidate = id ? (executionMap.get(id) ?? null) : null;
			const execution = (await matchesAuthenticatedGatewayExecution(
				row,
				gatewayId,
				env.CF_ACCOUNT_ID,
				candidate,
			))
				? candidate
				: null;
			// Auto Router calls are priced by the model the Gateway routed to.
			const routed =
				execution && row.provider === "workers-ai"
					? autoRoutedPricingIdentity(
							readProviderExecutionIdentity(execution),
							row.model,
						)
					: null;
			const pricing = execution
				? pricingUsage(
						row,
						reportedUsage.get(execution.billingReservationId ?? ""),
					)
				: null;
			const identity = execution && {
				provider: execution.provider,
				modelId: routed?.modelId ?? execution.requestModel,
				deploymentScope: routed?.deploymentScope ?? execution.deploymentScope,
				occurredAt: row.created_at,
			};
			let usagePrice = identity
				? await priceUsage(identity, pricing!.usage)
				: null;
			const referenceAccount = env.AWS_BEDROCK_ACCOUNT_ID?.trim();
			// An organization's own Bedrock key runs in its AWS account. AWS list
			// prices do not depend on the account, so Tedix's own rate prices it.
			if (
				identity &&
				usagePrice?.reason === "missing_rate" &&
				execution?.provider === "aws-bedrock" &&
				execution.settlementMode === "external" &&
				referenceAccount &&
				referenceAccount !== execution.providerResource
			)
				usagePrice = await priceUsage(
					{
						...identity,
						deploymentScope: bedrockDeploymentScope(
							referenceAccount,
							bedrockExecutionRegion(execution),
							execution.requestModel,
						),
					},
					pricing!.usage,
				);
			// An organization's own Anthropic, OpenAI, Azure or Bedrock key with no
			// governed rate is priced from its own models.dev catalog,
			// else the Gateway's own estimate of the call.
			if (
				identity &&
				usagePrice?.reason === "missing_rate" &&
				execution?.settlementMode === "external" &&
				(execution.provider === "anthropic" ||
					execution.provider === "openai" ||
					execution.provider === "google-ai-studio" ||
					execution.provider === "azure-openai" ||
					execution.provider === "aws-bedrock")
			) {
				const estimate = await (async () => {
					let modelId = execution.requestModel;
					if (execution.provider === "azure-openai") {
						const orgId = execution.organizationId;
						if (!azureKeys.has(orgId)) {
							const providers = await getOrganizationProviders(db, orgId);
							azureKeys.set(orgId, providers);
						}
						const providerId =
							execution.providerKeyId ?? providerKeyId("azure-openai");
						const key = azureKeys.get(orgId)?.[providerId]?.apiKey;
						if (azureKeyResource(key?.endpoint) === execution.providerResource)
							modelId = modelsDevModelIdForApiKey(key, modelId);
					}
					return estimateModelsDevCost(
						db,
						{ providerOrigin: execution.providerOrigin ?? "", modelId },
						pricing!.usage,
					);
				})().catch(() => null);
				const reported =
					typeof row.cost === "number" &&
					Number.isFinite(row.cost) &&
					row.cost >= 0
						? row.cost
						: null;
				if (estimate)
					usagePrice = {
						costUsd: estimate.costUsd,
						costMicros: null,
						rateVersionId: estimate.rateVersionId,
						reason: null,
					};
				else if (reported !== null)
					usagePrice = {
						costUsd: reported,
						costMicros: null,
						rateVersionId: "ai-gateway-reported",
						reason: null,
					};
			}
			const priced = usagePrice
				? {
						...usagePrice,
						note: pricing!.note,
						...(pricing!.note === "lost_usage_ended_call_report" && {
							usage: pricing!.usage,
						}),
					}
				: {
						costUsd: null,
						rateVersionId: null,
						reason: "unverified_execution",
					};
			const holdId = execution?.billingReservationId;
			if (recent && !holdId) continue;
			if (holdId && lostStreamUsage(row)) {
				const age = now - Date.parse(row.created_at);
				if (
					age < LOST_USAGE_GRACE_MS ||
					(priced.costUsd === null && age < RECENT_WINDOW_MS)
				) {
					// Keep the hold and leave the immutable ledger row open for a
					// late receipt, even when the cursor pass sees the log first.
					if (!deferredUsageAt || row.created_at < deferredUsageAt)
						deferredUsageAt = row.created_at;
					continue;
				}
			}
			if (recent && priced.costUsd === null) continue;
			toInsert.push(
				mapRowToCallCost(row, gatewayId, {
					...priced,
					execution,
					voiceUsage: voiceUsageByLogId.get(row.id) ?? null,
				}),
			);
		}

		if (toInsert.length > 0) {
			// Never insert a dangling foreign key — see demoteUnknownAttribution.
			const known = await loadKnownAttribution(db, toInsert);
			const {
				rows: safeRows,
				unknownOrgIds,
				unknownTediIds,
			} = demoteUnknownAttribution(toInsert, known.orgIds, known.tediIds);
			if (unknownOrgIds.length || unknownTediIds.length) {
				console.warn(
					`[gateway-cost-ingestion] ${gatewayId} page ${page}: demoted unknown attribution to NULL — orgs=[${unknownOrgIds.join(", ")}] tedis=[${unknownTediIds.join(", ")}]`,
				);
			}

			let inserted: Awaited<ReturnType<typeof insertCallCosts>> = [];
			try {
				inserted = await insertCallCosts(db, safeRows);
			} catch (error) {
				// Backstop: a batched insert is all-or-nothing, so ANY single bad row
				// would otherwise abort the batch, block the cursor, and re-fail on
				// every subsequent tick — forever. Fall back to per-row so the
				// offenders are isolated and dropped while everything else lands and
				// the cursor still advances. The ledger must degrade, never wedge.
				console.warn(
					`[gateway-cost-ingestion] ${gatewayId} page ${page} batch insert failed; retrying row-by-row`,
					{ exception: safeExceptionTopology(error) },
				);
				for (const row of safeRows) {
					try {
						inserted.push(...(await insertCallCosts(db, [row])));
					} catch (rowError) {
						// Counted via (safeRows.length - inserted.length) below.
						console.warn(
							`[gateway-cost-ingestion] ${gatewayId} dropping unwritable row gatewayLogId=${row.gatewayLogId}:`,
							rowError,
						);
					}
				}
			}

			ingested += inserted.length;
			skipped += safeRows.length - inserted.length;
			for (const row of inserted)
				if (
					!row.success &&
					row.costReason === "provider_rejected_no_usage" &&
					row.estimatedCostUsd === 0 &&
					(row.rawReportedCostUsd ?? 0) === 0 &&
					row.orgId &&
					row.billingReservationId
				)
					unchargedHolds.push({
						organizationId: row.orgId,
						holdId: row.billingReservationId,
					});
			if (!recent) await settleReceiptCosts(db, gatewayId, costRows, inserted);
			// Only `inserted` rows emit — the same dedupe that makes the D1 write
			// idempotent keeps the Analytics Engine mirror free of replay doubles.
			// The run emits once at the end so its rows merge into few points.
			for (const insertedRow of inserted)
				analytics.push(
					callCostAnalyticsEvent({
						...insertedRow,
						reasoningTokens:
							reasoningByLogId.get(insertedRow.gatewayLogId) ?? null,
					}),
				);

			if (inserted.length === 0 && !recent) {
				// ON CONFLICT DO NOTHING returns zero when every page row was
				// already written before the cursor advanced. Do not mistake that
				// idempotent replay for a D1 outage. Require exact durable IDs from
				// this gateway; an incomplete or failed read must hold the cursor.
				const pageIds = new Set(safeRows.map((row) => row.gatewayLogId));
				let allDurable = false;
				try {
					const existing = await getExistingGatewayLogIds(db, gatewayId, [
						...pageIds,
					]);
					const durableIds = new Set(existing);
					allDurable = [...pageIds].every((id) => durableIds.has(id));
				} catch (readError) {
					console.error(
						`[gateway-cost-ingestion] ${gatewayId} page ${page} durability read failed:`,
						readError,
					);
				}
				if (!allDurable) {
					failure = `page ${page}: 0/${safeRows.length} rows written and not all page IDs confirmed durable; cursor held for retry`;
					console.error(
						`[gateway-cost-ingestion] ${gatewayId} page ${page}: page durability incomplete — holding cursor at (${closedCreatedAt}, ${closedLogId}) so the page retries next tick`,
					);
					break;
				}
			}
		}

		if (
			!recent &&
			closedRow &&
			closedRow.created_at > closedCreatedAt &&
			(!deferredUsageAt || closedRow.created_at < deferredUsageAt)
		) {
			const advanced = await advanceCursor(
				db,
				gatewayId,
				expectedCursor,
				closedRow.created_at,
				closedRow.id,
			);
			if (!advanced) {
				// Page offsets came from the old cursor. Another tick now owns the
				// newer offset, so continuing would risk skipping a timestamp tie.
				contended = true;
				break;
			}
			closedCreatedAt = closedRow.created_at;
			closedLogId = closedRow.id;
			expectedCursor = {
				lastLogCreatedAt: closedCreatedAt,
				lastLogId: closedLogId,
			};
		}
		pendingLastRow = rows.at(-1);

		if (rows.length < PER_PAGE) {
			// Caught up — nothing more to page through this tick.
			break;
		}
		if (page === maxPages && !recent) {
			// One bounded lookahead distinguishes a closed final-page timestamp
			// from a tie crossing the cap. Never persist that timestamp merely
			// because the page budget ran out.
			try {
				const lookahead = await fetchLogsPage(
					env,
					gatewayId,
					page + 1,
					sinceIso,
				);
				if (lookahead.result?.[0]?.created_at === lastTimestamp) {
					failure = `page ${page}: timestamp tie crosses the page cap; cursor held for retry`;
				} else if (
					lastTimestamp &&
					lastTimestamp > closedCreatedAt &&
					(!deferredUsageAt || lastTimestamp < deferredUsageAt)
				) {
					const advanced = await advanceCursor(
						db,
						gatewayId,
						expectedCursor,
						lastTimestamp,
						rows.at(-1)!.id,
					);
					if (advanced) {
						closedCreatedAt = lastTimestamp;
						closedLogId = rows.at(-1)!.id;
					} else contended = true;
				}
			} catch (error) {
				failure = `page ${page + 1} lookahead failed; cursor held: ${error instanceof Error ? error.message : String(error)}`;
			}
		}
	}

	return { gatewayId, ingested, skipped, failure, contended, unchargedHolds };
}

/**
 * Ingest new AI Gateway log rows for every active platform gateway, writing
 * one `tedi_call_costs` row per gateway log row and advancing each gateway's
 * cursor. Errors on one gateway do not block the other (each is isolated by
 * `fetchLogsPage`'s own try/catch — a hard failure there just breaks that
 * gateway's page loop for this tick, leaving its cursor unadvanced past the
 * last successfully processed page so the next tick resumes forward).
 */
export async function ingestGatewayLogCosts(
	db: DbClient,
	env: GatewayCostIngestionEnv,
	options?: {
		maxPagesPerGateway?: number;
		/** Record only recent ended calls that hold credits; leave the cursor. */
		recentOnly?: boolean;
	},
): Promise<GatewayIngestionResult[]> {
	const maxPages = options?.maxPagesPerGateway ?? MAX_PAGES_PER_RUN;
	if (
		!Number.isSafeInteger(maxPages) ||
		maxPages < 1 ||
		maxPages > MAX_PAGES_PER_RUN
	)
		throw new Error("Gateway ingestion page budget must be between 1 and 40");
	const configuredGateway = env.AI_GATEWAY_LLM_ID?.trim();
	if (!configuredGateway)
		throw new Error(
			"AI_GATEWAY_LLM_ID is not set — configure the installation's gateway before ingesting costs.",
		);
	// Include platform-unattributed AI Search/catalog spend, without duplicate reads.
	const gatewayIds = options?.recentOnly
		? [configuredGateway]
		: [...new Set([configuredGateway, "default"])];
	const recentSinceIso = options?.recentOnly
		? new Date(Date.now() - RECENT_WINDOW_MS).toISOString()
		: undefined;
	// Fail LOUD on a missing credential rather than firing 40 pages of doomed
	// requests per gateway and reporting them as an ordinary fetch failure. An
	// unset secret is an operator problem, and it must read like one.
	if (!env.CF_AI_GATEWAY_TOKEN?.trim()) {
		const failure =
			"CF_AI_GATEWAY_TOKEN is not set — the cost ledger CANNOT be written. Set the Worker secret (see wrangler.jsonc secrets.required).";
		console.error(`[gateway-cost-ingestion] ${failure}`);
		return gatewayIds.map((gatewayId) => ({
			gatewayId,
			ingested: 0,
			skipped: 0,
			failure,
			unchargedHolds: [],
		}));
	}

	const results: GatewayIngestionResult[] = [];
	const priceUsage = createProviderUsagePricer(env);
	const analytics: CallCostAnalyticsEvent[] = [];
	try {
		// Sequential, not parallel — keeps D1 write pressure and CF API burst modest.
		for (const gatewayId of gatewayIds) {
			results.push(
				await ingestGateway(
					db,
					env,
					gatewayId,
					maxPages,
					priceUsage,
					analytics,
					recentSinceIso,
				),
			);
		}
	} finally {
		emitCallCostDataPoints(env.D1_REQUESTS, analytics);
	}

	return results;
}
