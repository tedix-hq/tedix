import { BILLING_FIGURES_PATH } from "@tedix/api-contract/utils/billing-figure-tools";
import { runAppsCommand } from "./apps-stats";
import { runAuditCommand } from "./audit";
import { runConnectionsCommand } from "./connections";
import { runGrowthCommand } from "./growth";
import { runHarnessCommand } from "./harness";
import type { TedixHomeClient } from "./home-client";
import { runModelsCommand } from "./models";
import { osOrigin } from "./open";
import { runOrgUsageCommand } from "./org-usage";
import { runResidencyCommand } from "./residency";
import type { CliOptions } from "./shared";

export async function runGatewayAudit(
	client: TedixHomeClient,
	options: CliOptions,
) {
	process.exitCode = await runAuditCommand({
		client,
		json: options.json,
		positionals: options.positionals ?? [],
		limit: options.limit,
		cursor: options.cursor,
		audit: options.audit,
	});
}

export async function runGatewayResidency(
	client: TedixHomeClient,
	options: CliOptions,
) {
	process.exitCode = await runResidencyCommand({
		client,
		json: options.json,
		positionals: options.positionals ?? [],
	});
}

export async function runGatewayHarness(
	client: TedixHomeClient,
	options: CliOptions,
) {
	process.exitCode = await runHarnessCommand({
		client,
		json: options.json,
		positionals: options.positionals ?? [],
		limit: options.limit,
		base: options.harnessBase,
	});
}

export async function runGatewayConnections(
	client: TedixHomeClient,
	options: CliOptions,
) {
	process.exitCode = await runConnectionsCommand({
		client,
		json: options.json,
		staleAccounts: options.staleAccounts,
		positionals: options.positionals ?? [],
	});
}

export async function runGatewayGrowth(
	client: TedixHomeClient,
	options: CliOptions,
) {
	process.exitCode = await runGrowthCommand({
		client,
		json: options.json,
		positionals: options.positionals ?? [],
		limit: options.limit,
	});
}

export async function runGatewayApps(
	client: TedixHomeClient,
	options: CliOptions,
) {
	console.log(
		await runAppsCommand(client, options.positionals ?? [], {
			json: options.json,
			period: options.usagePeriod,
		}),
	);
}

export async function runGatewayModels(
	client: TedixHomeClient,
	options: CliOptions,
) {
	console.log(
		await runModelsCommand(client, options.positionals ?? [], {
			json: options.json,
			provider: options.modelsProvider,
		}),
	);
}

export async function runGatewayUsage(
	client: TedixHomeClient,
	options: CliOptions,
) {
	try {
		console.log(
			await runOrgUsageCommand(client, options.positionals ?? [], {
				json: options.json,
				period: options.usagePeriod,
				tediId: options.usageTedi,
				source: options.usageSource,
				model: options.usageModel,
				limit: options.limit,
			}),
		);
	} catch (error) {
		if (
			!options.json &&
			error instanceof Error &&
			/"reason"\s*:\s*"billing_figures_private"/.test(error.message)
		) {
			const origin = osOrigin(options.organization, process.env);
			throw new Error(
				`Ask someone with billing access to open ${new URL(BILLING_FIGURES_PATH, origin).href} to see usage.`,
			);
		}
		throw error;
	}
}
