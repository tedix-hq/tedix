/**
 * Providers admission for document conversion (PDF to Markdown).
 *
 * Content ingest, workspace file reads and Google Drive PDF reads turn a PDF
 * into Markdown with Workers AI `toMarkdown`. Each conversion runs on one
 * route the organization's Providers admit:
 *
 * - its own Workers AI key (Settings > Providers), tried in Providers order.
 *   The call goes to the key's Cloudflare account over the REST API, counts
 *   against the key's monthly spend limit, and writes a tenant-paid ledger
 *   row (gateway id `provider-document`) that shows in the key's usage.
 * - Tedix's Workers AI binding, only while Tedix credits are on and, after an
 *   own key, only when the organization allows fallback to Tedix included.
 *   Its ledger row has gateway id `tedix-document`.
 *
 * Data residency is checked on the final route before the document is sent.
 * No EU provider catalog entry covers document conversion, so an organization
 * that requires EU processing gets no conversion route. A route that cannot
 * be admitted, or whose provider call fails, moves the call to the next
 * admitted route; each move is written as `provider.transition`.
 *
 * Cloudflare does not charge for PDF conversion, so the receipt records the
 * call and its tokens at zero cost; no credits are held.
 */

import { coreDb } from "@tedix/db/core-store/scope";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import type { DbClient } from "@tedix/db/client";
import { callCostAnalyticsEvent } from "@tedix/api-contract/schemas/call-cost-analytics";
import type { ModelPayer } from "@tedix/api-contract/schemas/model-catalog";
import { WORKERS_AI_KEY_ORIGIN } from "@tedix/api-contract/schemas/provider-execution";
import type { RuntimeEntitlementDenialCode } from "@tedix/api-contract/schemas/runtime-entitlements";
import { tedixCreditsOff } from "@tedix/api-contract/utils/runner-provider-order";
import {
	PROVIDER_DOCUMENT_GATEWAY_ID,
	TEDIX_DOCUMENT_GATEWAY_ID,
} from "@tedix/db/queries/billing/provider-key-spend";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import { insertCallCosts } from "@tedix/db/queries/tedi-usage";
import { emitCallCostDataPoints } from "../lib/analytics-engine-call-costs";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import {
	admitRoute,
	type ConversionResult,
	convertOnOwnAccount,
	DOCUMENT_CONVERSION_MODEL,
	DocumentConversionRefusal,
	type PlannedRoute,
	planDocumentConversionRoutes,
} from "./document-conversion-routes";
import {
	type ProviderTransition,
	recordProviderTransitions,
} from "./provider-transitions";

export {
	DOCUMENT_CONVERSION_MODEL,
	DocumentConversionRefusal,
	planDocumentConversionRoutes,
};

/** Where a conversion was asked for; part of each receipt's source. */
export type DocumentConversionSurface =
	| "content-ingest"
	| "workspace-file"
	| "drive-pdf";

export interface DocumentConversionEnv extends CoreStoreEnv {
	AI?: Pick<Ai, "toMarkdown">;
	SECRETS_MASTER_KEY?: string;
	D1_REQUESTS?: Parameters<typeof emitCallCostDataPoints>[0];
}

export interface DocumentConversionSubject {
	organizationId: string;
	tediId?: string | null;
	surface: DocumentConversionSurface;
}

/** The admitted provider could not convert this document. */
export class DocumentConversionFailed extends Error {
	constructor(readonly reason: string) {
		super(`Document conversion failed: ${reason}`);
		this.name = "DocumentConversionFailed";
	}
}

/** Write one attributed ledger row for a conversion a provider answered. */
async function recordConversion(
	env: DocumentConversionEnv,
	db: DbClient,
	subject: DocumentConversionSubject,
	input: {
		callId: string;
		route: PlannedRoute;
		account: string | null;
		tokens: number;
		success: boolean;
		now: string;
	},
) {
	const gatewayId =
		input.route.payer === "tenant"
			? PROVIDER_DOCUMENT_GATEWAY_ID
			: TEDIX_DOCUMENT_GATEWAY_ID;
	const inserted = await insertCallCosts(db, [
		{
			id: crypto.randomUUID(),
			orgId: subject.organizationId,
			tediId: subject.tediId ?? null,
			gatewayLogId: `${gatewayId}:${input.callId}:${input.route.providerId}`,
			gatewayId,
			snapshotAt: input.now,
			model: DOCUMENT_CONVERSION_MODEL,
			provider: "workers-ai",
			providerResource: input.account,
			providerBaseUrl: input.account ? WORKERS_AI_KEY_ORIGIN : null,
			deployment: null,
			runId: null,
			workItemId: null,
			sessionType: subject.tediId ? "tedi" : "kernel",
			// A key's spend reads `<provider id>:document:*` rows.
			source: `${input.route.providerId}:document:${subject.surface}`,
			inputTokens: 0,
			outputTokens: input.tokens,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalTokens: input.tokens,
			// Cloudflare does not charge for PDF conversion.
			estimatedCostUsd: 0,
			executionId: null,
			rateVersionId: null,
			costBasis: "unknown",
			costReason:
				input.route.payer === "tenant"
					? "tenant_paid_free_conversion"
					: "tedix_paid_free_conversion",
			sessionCount: 1,
			success: input.success,
			cached: false,
			dataQuality: "ok",
		},
	]);
	emitCallCostDataPoints(env.D1_REQUESTS, inserted.map(callCostAnalyticsEvent));
}

const step = (
	from: PlannedRoute,
	to: PlannedRoute,
	reason: ProviderTransition["reason"],
): ProviderTransition => ({
	fromProvider: from.providerId,
	toProvider: to.providerId,
	fromPayer: from.payer satisfies ModelPayer,
	toPayer: to.payer satisfies ModelPayer,
	reason,
});

/**
 * Convert one PDF to Markdown on the first route the organization's
 * Providers admit. Throws {@link DocumentConversionRefusal} when no route is
 * admitted and {@link DocumentConversionFailed} when the provider answered
 * that this document cannot be converted.
 */
export async function convertDocumentToMarkdown(
	env: DocumentConversionEnv,
	subject: DocumentConversionSubject,
	file: { name: string; blob: Blob },
	options: {
		fetchImpl?: typeof fetch;
		nowMs?: () => number;
		signal?: AbortSignal;
	} = {},
): Promise<{
	data: string;
	tokens: number;
	providerId: string;
	payer: ModelPayer;
}> {
	const clock = options.nowMs ?? Date.now;
	const fetchImpl = options.fetchImpl ?? fetch;
	const { signal } = options;
	if (!subject.organizationId.trim())
		throw new DocumentConversionRefusal(
			"residency_policy_unavailable",
			"Organization attribution is required before document conversion. No document was sent.",
		);
	const db = coreDb(env);
	const policy =
		(await getOrganizationRunnerPolicy(db, subject.organizationId)) ?? null;
	const routes = planDocumentConversionRoutes(policy, !!env.AI);
	const callId = crypto.randomUUID();
	const transitions: ProviderTransition[] = [];
	let refusal: RuntimeEntitlementDenialCode | null = null;
	try {
		for (const [index, route] of routes.entries()) {
			signal?.throwIfAborted();
			const next = routes[index + 1];
			const admitted = await admitRoute(
				env,
				db,
				policy,
				subject.organizationId,
				route,
				clock(),
			);
			signal?.throwIfAborted();
			if (admitted.kind === "next") {
				refusal ??= admitted.code;
				if (next) transitions.push(step(route, next, admitted.code));
				continue;
			}
			let converted: ConversionResult;
			try {
				converted =
					admitted.kind === "tenant"
						? await convertOnOwnAccount(fetchImpl, admitted, file, signal)
						: ((await admitted.ai.toMarkdown(file)) as ConversionResult);
			} catch (error) {
				signal?.throwIfAborted();
				console.warn("Document conversion provider call failed", {
					providerId: route.providerId,
					exception: safeExceptionTopology(error),
				});
				refusal ??= "model_route_unavailable";
				if (next) transitions.push(step(route, next, "provider_failed"));
				continue;
			}
			await recordConversion(env, db, subject, {
				callId,
				route,
				account: admitted.kind === "tenant" ? admitted.account : null,
				tokens: converted.format === "markdown" ? converted.tokens : 0,
				success: converted.format === "markdown",
				now: new Date(clock()).toISOString(),
			});
			// The document itself will not convert on another route either.
			if (converted.format === "error")
				throw new DocumentConversionFailed(converted.error);
			return {
				data: converted.data,
				tokens: converted.tokens,
				providerId: route.providerId,
				payer: route.payer,
			};
		}
	} finally {
		if (transitions.length)
			await recordProviderTransitions(db, {
				organizationId: subject.organizationId,
				idempotencyKey: `document:${callId}`,
				model: DOCUMENT_CONVERSION_MODEL,
				transitions,
			});
	}
	if (refusal) throw new DocumentConversionRefusal(refusal);
	throw tedixCreditsOff(policy)
		? new DocumentConversionRefusal("tedix_credits_off")
		: new DocumentConversionRefusal(
				"model_route_unavailable",
				"No document conversion provider is available for this organization. An organization owner can add a Workers AI key on Settings > Providers.",
			);
}
