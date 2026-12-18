import * as z from "zod";
import {
	providerKeySpendResultSchema,
	testProviderKeyResultSchema,
	testRunnerGatewayResultSchema,
} from "@tedix/api-contract/schemas/runner-provider-io";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { orderedProviders } from "@tedix/api-contract/utils/runner-provider-order";
import { normalizeCodeResult, truncationErrorMessage } from "./code-result";
import { errorText } from "./format-trace-inspect";
import { parseRunnerPolicyResult } from "./runner-policy-client";
import { parseServerResponse } from "./server-response";
import { stripControlChars } from "./terminal";
import { usageTable } from "./usage";
import { callConfiguredNativeTool } from "./work-native";
import type { NativeToolContext } from "./work";

export function providersUsage(): string {
	return `tedix providers list [--json]
tedix providers test <id> [--json]

list shows providers in the same order as the Providers page, including any the
organization inherits from Tedix. The table shows id, name, kind, on or off, status
and this month's estimated spend (own keys and gateways; other kinds show "-").
It says so when there are no providers.
test makes one short live call through an own-key or gateway provider, the same test as the
Providers page, and prints the model it called and the result. Keys are never shown.
Status is "spend limit reached" at or over the monthly limit, else the latest scheduled
check, else the last recorded calls; the Providers page also reads runner reports.
Owners can test gateways and any own key; admins can test only own keys added on
the Providers page. test does not switch a provider on.`;
}

export interface ProvidersCommandContext extends NativeToolContext {
	json: boolean;
	positionals: string[];
}

async function call<T>(
	ctx: NativeToolContext,
	tool: string,
	input: Record<string, unknown>,
	schema: z.ZodType<T>,
): Promise<T> {
	const raw = await callConfiguredNativeTool(ctx, `tedis.${tool}`, input);
	const normalized = normalizeCodeResult(raw);
	if (normalized.truncated) throw new Error(truncationErrorMessage(normalized));
	return parseServerResponse(
		schema,
		normalized.value,
		`The dispatcher.${tool} response`,
	);
}

const clean = (value: string | null | undefined) =>
	stripControlChars(value ?? "");

async function readPolicy(ctx: NativeToolContext) {
	const raw = await callConfiguredNativeTool(
		ctx,
		"tedis.get_runner_policy",
		{},
	);
	const normalized = normalizeCodeResult(raw);
	if (normalized.truncated) throw new Error(truncationErrorMessage(normalized));
	return parseRunnerPolicyResult(normalized.value)?.policy;
}

type Spend = z.infer<typeof providerKeySpendResultSchema>["providers"][number];

type Check = z.infer<typeof providerKeySpendResultSchema>["checks"][number];

export function statusOf(
	enabled: boolean,
	spend: Spend | undefined,
	checks: Check[] = [],
	limitUsd?: number,
): string {
	if (!enabled) return "off";
	if (limitUsd !== undefined && spend && spend.costUsd >= limitUsd)
		return "spend limit reached";
	const check = checks.reduce<Check | undefined>(
		(latest, c) => (!latest || c.checkedAt > latest.checkedAt ? c : latest),
		undefined,
	);
	if (check) return check.ok ? "working" : "error";
	if (
		spend?.lastErrorAt &&
		(!spend.lastSuccessAt || spend.lastErrorAt > spend.lastSuccessAt)
	)
		return "error";
	if (spend?.lastSuccessAt) return "working";
	return "not checked";
}

export interface ProviderListRow {
	id: string;
	name: string;
	kind: string;
	enabled: boolean;
	status: string;
	spendUsd: number | null;
}

export function providersTable(rows: ProviderListRow[]): string {
	if (!rows.length) return "No providers are set up.";
	return usageTable(
		["ID", "Name", "Kind", "On", "Status", "Spend"],
		rows.map((row) => [
			clean(row.id),
			clean(row.name),
			row.kind,
			row.enabled ? "on" : "off",
			row.status,
			row.spendUsd === null ? "-" : `$${row.spendUsd.toFixed(2)}`,
		]),
	);
}

export function unknownProviderMessage(
	id: string,
	providers: Record<
		string,
		{ kind: string; gateway?: unknown; apiKey?: unknown }
	>,
): string {
	const testable = Object.entries(providers)
		.filter(
			([, provider]) =>
				(provider.kind === "gateway" && provider.gateway) || provider.apiKey,
		)
		.map(([providerId]) => clean(providerId));
	const listed = testable.length
		? `Testable providers: ${testable.join(", ")}`
		: "There are no testable providers.";
	return `No provider "${clean(id)}" in this organization. ${listed}`;
}

interface TestOutcome {
	status: string;
	ok: boolean;
	model: string | null;
	models: string[];
	latencyMs: number;
	error?: string;
}

export async function runProvidersCommand(
	ctx: ProvidersCommandContext,
): Promise<number> {
	const args = [...ctx.positionals];
	const verb = args.shift() ?? "list";
	try {
		if (
			(verb !== "list" && verb !== "test") ||
			(verb === "list" && args.length) ||
			(verb === "test" && args.length !== 1)
		)
			throw new Error(providersUsage());
		const policy = await readPolicy(ctx);

		if (verb === "list") {
			const spend = await call(
				ctx,
				"get_provider_key_spend",
				{},
				providerKeySpendResultSchema,
			);
			const byId = new Map(spend.providers.map((p) => [p.providerId, p]));
			const providers = orderedProviders(
				effectiveProviders(policy),
				policy?.sourceOrder,
			);
			const rows = providers.map(([id, provider]) => {
				const used = byId.get(id);
				return {
					id,
					name: provider.name,
					kind: provider.kind,
					enabled: provider.enabled,
					status: statusOf(
						provider.enabled,
						used,
						spend.checks.filter((c) => c.providerId === id),
						provider.monthlySpendLimitUsd,
					),
					spendUsd: used ? used.costUsd : null,
					...(used?.unpricedCalls && { unpricedCalls: used.unpricedCalls }),
				};
			});
			if (ctx.json)
				console.log(
					JSON.stringify(
						{
							since: spend.since,
							providers: rows,
							continuation: spend.continuation,
						},
						null,
						2,
					),
				);
			else {
				console.log(providersTable(rows));
				if (spend.continuation?.length)
					console.log(
						"Some provider spend information did not finish loading.",
					);
				if (rows.some((row) => row.unpricedCalls))
					console.log("Spend excludes calls with no price.");
			}
			return 0;
		}

		const id = args[0]!;
		const provider = policy?.providers?.[id];
		if (!provider)
			throw new Error(unknownProviderMessage(id, policy?.providers ?? {}));
		let result: TestOutcome;
		if (provider.kind === "gateway" && provider.gateway) {
			const model = Object.keys(provider.models).find(
				(slug) => !provider.models[slug]?.hidden,
			);
			const r = await call(
				ctx,
				"test_runner_gateway",
				{ gateway: provider.gateway, ...(model ? { model } : {}) },
				testRunnerGatewayResultSchema,
			);
			const error = r.call.error ?? r.modelsError;
			result = {
				status: r.call.ok ? "ok" : r.status,
				ok: r.call.ok,
				model: r.call.model,
				models: r.models,
				latencyMs: r.call.latencyMs,
				...(error ? { error } : {}),
			};
		} else if (provider.apiKey) {
			const r = await call(
				ctx,
				"test_provider_key",
				{ apiKey: provider.apiKey },
				testProviderKeyResultSchema,
			);
			result = {
				status: r.status,
				ok: r.ok,
				model: r.model,
				models: r.models,
				latencyMs: r.latencyMs,
				...(r.error ? { error: r.error } : {}),
			};
		} else
			throw new Error(
				`Provider "${clean(id)}" is a ${provider.kind} provider; only own keys and gateways can be tested`,
			);
		if (ctx.json) console.log(JSON.stringify({ id, ...result }, null, 2));
		else {
			console.log(
				`${clean(id)}  ${result.ok ? "ok" : `failed (${result.status})`}  model ${clean(result.model) || "none"}  ${result.latencyMs} ms  ${result.models.length} models listed`,
			);
			if (result.error) console.log(`  ${clean(result.error)}`);
		}
		return result.ok ? 0 : 1;
	} catch (error) {
		console.error(errorText(error));
		return 1;
	}
}
