import type {
	providerKeySpendInputSchema,
	providerKeySpendResultSchema,
} from "@tedix/api-contract/schemas/runner-provider-io";
import type { DbClient } from "@tedix/db/client";
import {
	providerKeySpendAttribution,
	providerKeySpendMonthStart,
	readProviderKeyLedger,
} from "@tedix/db/queries/billing/provider-key-spend";
import { listProviderConnectionChecks } from "@tedix/db/queries/provider-connection-checks";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import { readRunnerUsage } from "@tedix/db/queries/work-items/work-cost-queries";
import { isStatementTimeout } from "@tedix/db/utils/query-failure";
import type { z } from "zod";
import {
	RUNNER_BEDROCK_EXCLUDES,
	summarizeRunnerBedrock,
} from "../lib/runner-bedrock-spend";

type SpendInput = z.infer<typeof providerKeySpendInputSchema>;
type SpendReport = z.infer<typeof providerKeySpendResultSchema>;

// The MCP RPC transport allows 15 seconds, including API authentication,
// isolate startup and response serialization. Reserve time for those stages.
const READ_BUDGET_MS = 9_000;

function summarizeKey(
	providerId: string,
	{
		usage,
		lastSuccessAt,
		lastErrorAt,
		lastErrorModel,
		unpricedCalls,
	}: Awaited<ReturnType<typeof readProviderKeyLedger>>,
): SpendReport["providers"][number] {
	// The totals are the sum of the same rows the chart and table show.
	const byDay = new Map<string, { costUsd: number; calls: number }>();
	const byModel = new Map<
		string,
		{ tokens: number; calls: number; costUsd: number }
	>();
	for (const r of usage) {
		const d = byDay.get(r.day) ?? { costUsd: 0, calls: 0 };
		d.costUsd += r.costUsd;
		d.calls += r.calls;
		byDay.set(r.day, d);
		const m = byModel.get(r.model) ?? {
			tokens: 0,
			calls: 0,
			costUsd: 0,
		};
		m.tokens += r.tokens;
		m.calls += r.calls;
		m.costUsd += r.costUsd;
		byModel.set(r.model, m);
	}
	return {
		providerId,
		costUsd: usage.reduce((n, r) => n + r.costUsd, 0),
		calls: usage.reduce((n, r) => n + r.calls, 0),
		lastSuccessAt,
		lastErrorAt,
		lastErrorModel,
		...(unpricedCalls > 0 && { unpricedCalls }),
		daily: [...byDay]
			.map(([day, v]) => ({ day, ...v }))
			.sort((a, b) => a.day.localeCompare(b.day)),
		models: [...byModel]
			.map(([model, v]) => ({ model, ...v }))
			.sort((a, b) => b.costUsd - a.costUsd),
	};
}

export async function readProviderKeySpendReport(
	db: DbClient,
	organizationId: string,
	input: SpendInput,
): Promise<SpendReport> {
	const started = Date.now();
	const deadline = started + READ_BUDGET_MS;
	const since = providerKeySpendMonthStart(new Date(started));
	const continuation: SpendInput[] = [];
	const providers: SpendReport["providers"] = [];

	async function read<T>(
		resume: SpendInput,
		run: () => Promise<T>,
	): Promise<T | undefined> {
		const remaining = deadline - Date.now();
		if (remaining > 0) {
			let cancelTimer: (() => void) | undefined;
			try {
				const value = await Promise.race([
					run(),
					new Promise<undefined>((resolve) => {
						const timer = setTimeout(resolve, remaining);
						cancelTimer = () => clearTimeout(timer);
					}),
				]);
				if (value !== undefined && Date.now() < deadline) return value;
			} catch (error) {
				if (
					!isStatementTimeout(error) &&
					!(error instanceof DOMException && error.name === "TimeoutError")
				)
					throw error;
			} finally {
				cancelTimer?.();
			}
			console.info({
				event: "provider_key_spend_budget_exceeded",
				section: resume.section,
				elapsedMs: Date.now() - started,
			});
		}
		continuation.push(resume);
	}

	const section = input.providerId ? "providers" : input.section;
	const checks =
		!section || section === "checks"
			? await read({ section: "checks" }, () =>
					listProviderConnectionChecks(db, organizationId),
				)
			: undefined;
	if (!section || section === "providers") {
		const configured = await read(
			{
				section: "providers",
				...(input.providerId && { providerId: input.providerId }),
			},
			() => getOrganizationProviders(db, organizationId),
		);
		if (configured) {
			type Attribution = ReturnType<typeof providerKeySpendAttribution>;
			const keyed = Object.entries(configured).flatMap<
				Attribution & { providerId: string }
			>(([providerId, provider]) => {
				if (provider.kind === "api_key" && provider.apiKey) {
					return [
						{
							providerId,
							...providerKeySpendAttribution(
								configured,
								providerId,
								provider.apiKey,
							),
						},
					];
				}
				if (provider.kind === "gateway" && providerId.startsWith("gateway/"))
					return [
						{
							providerId,
							provider: "tenant" as const,
							providerResource: null,
							gatewayProviderId: providerId,
						},
					];
				return [];
			});

			for (const { providerId, ...attribution } of keyed) {
				if (input.providerId && providerId !== input.providerId) continue;
				const ledger = await read({ section: "providers", providerId }, () =>
					readProviderKeyLedger(
						db,
						{ organizationId, ...attribution, since },
						deadline - Date.now(),
					),
				);
				if (ledger) providers.push(summarizeKey(providerId, ledger));
			}
		}
	}
	const runner =
		!section || section === "runner"
			? await read({ section: "runner" }, () =>
					readRunnerUsage(db, {
						orgId: organizationId,
						from: since,
						to: new Date(started).toISOString(),
						hourly: false,
						groupsDeadline: deadline,
					}),
				)
			: undefined;
	return {
		since,
		checks: checks ?? [],
		providers,
		excludes: [...RUNNER_BEDROCK_EXCLUDES],
		runnerBedrock: runner ? summarizeRunnerBedrock(runner.groups) : null,
		...(continuation.length > 0 && { continuation }),
	};
}
