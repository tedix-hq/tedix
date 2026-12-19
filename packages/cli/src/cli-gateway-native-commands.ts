import { runAttentionCommand } from "./attention";
import { runCapabilitiesCommand } from "./capabilities";
import { runDecideCommand } from "./decide";
import { type parseEventWebhook, runEventWebhook } from "./events";
import type { TedixHomeClient } from "./home-client";
import { runMachinesCommand } from "./machines";
import { runMembersCommand } from "./members";
import { runMemoryExpertise } from "./memory-expertise";
import {
	exportMemoryBundle,
	importMemoryBundle,
	readMemory,
	readMemoryRevisions,
} from "./memory";
import { fileNativeBootstrapCache } from "./native-bootstrap-cache";
import { type parseOutputShow, showOutput } from "./output-show";
import { runProviderEventsCommand } from "./provider-events";
import { runProvidersCommand } from "./providers";
import { runRolesCommand } from "./roles";
import { runRulesCommand } from "./rules";
import type { CliOptions } from "./shared";
import { callConfiguredNativeTool } from "./work-native";

type NativeCommandScope = {
	client: TedixHomeClient;
	options: CliOptions;
	workspace: string;
	authSource: string;
	signal: AbortSignal;
};

function nativeContext({
	client,
	options,
	workspace,
	authSource,
	signal,
}: NativeCommandScope) {
	return {
		client,
		workspace,
		mcpUrl: options.url,
		bootstrapCache: fileNativeBootstrapCache(),
		nativeCacheScope: JSON.stringify([workspace, authSource]),
		signal,
	};
}

function nativeCommandOptions(scope: NativeCommandScope) {
	return {
		...nativeContext(scope),
		json: scope.options.json,
		positionals: scope.options.positionals ?? [],
	};
}

export async function runGatewayDecide(scope: NativeCommandScope) {
	process.exitCode = await runDecideCommand({
		...nativeCommandOptions(scope),
		limit: scope.options.limit,
	});
}

export async function runGatewayAttention(
	command: "deck" | "feed",
	scope: NativeCommandScope,
) {
	const { options } = scope;
	process.exitCode = await runAttentionCommand(command, {
		...nativeCommandOptions(scope),
		until: options.deckUntil,
		projectId: options.workProject,
		limit: options.limit,
	});
}

export async function runGatewayMembers(scope: NativeCommandScope) {
	process.exitCode = await runMembersCommand({
		...nativeCommandOptions(scope),
		limit: scope.options.limit,
		offset: scope.options.offset,
	});
}

export async function runGatewayRules(scope: NativeCommandScope) {
	process.exitCode = await runRulesCommand({
		...nativeCommandOptions(scope),
		limit: scope.options.limit,
		offset: scope.options.offset,
	});
}

export async function runGatewayCapabilities(scope: NativeCommandScope) {
	process.exitCode = await runCapabilitiesCommand(nativeCommandOptions(scope));
}

export async function runGatewayProviders(scope: NativeCommandScope) {
	process.exitCode = await runProvidersCommand(nativeCommandOptions(scope));
}

export async function runGatewayMachines(scope: NativeCommandScope) {
	process.exitCode = await runMachinesCommand({
		...nativeCommandOptions(scope),
		limit: scope.options.limit,
		cursor: scope.options.cursor,
	});
}

export async function runGatewayMemory(scope: NativeCommandScope) {
	const { client, options } = scope;
	const { positionals } = options;
	switch (positionals?.[0]) {
		case "expertise":
			process.exitCode = await runMemoryExpertise({
				client,
				json: options.json,
				positionals,
			});
			return;
		case "export":
			console.log(
				await exportMemoryBundle(client, positionals, {
					...options.memoryTransfer,
					json: options.json,
				}),
			);
			return;
		case "import":
			console.log(
				await importMemoryBundle(client, positionals, {
					...options.memoryTransfer,
					json: options.json,
				}),
			);
			return;
		case "revisions":
			console.log(await readMemoryRevisions(client, positionals, options));
			return;
		default:
			console.log(await readMemory(nativeCommandOptions(scope)));
	}
}

export async function runGatewaySupervisorActivity(scope: NativeCommandScope) {
	const { readSupervisorActivity } = await import("./supervise-activity");
	console.log(
		await readSupervisorActivity(nativeContext(scope), scope.options.json),
	);
}

export async function runGatewayEvents(
	scope: NativeCommandScope,
	eventWebhook: ReturnType<typeof parseEventWebhook> | undefined,
) {
	const { client, options, authSource, signal } = scope;
	if (!eventWebhook) {
		process.exitCode = await runProviderEventsCommand({
			...nativeCommandOptions(scope),
			yes: options.yes,
		});
		return;
	}

	if (authSource.startsWith("external-agent:"))
		throw new Error("Event webhooks require a human OAuth sign-in.");
	const result = await runEventWebhook(client, eventWebhook, {
		mcpUrl: options.url,
		signal,
	});
	if (options.json) console.log(JSON.stringify(result, null, 2));
	else if (eventWebhook.verb === "set") {
		for (const sub of result.subscriptions)
			console.log(
				`Subscribed to ${sub.name}. Renew before ${sub.refreshBefore}.`,
			);
	} else
		console.log(
			result.removed
				? "Event webhook removed."
				: "No event webhook saved for this sign-in on this machine.",
		);
}

export async function runGatewayRoles(scope: NativeCommandScope) {
	process.exitCode = await runRolesCommand({
		...nativeCommandOptions(scope),
		yes: scope.options.yes,
	});
}

export async function runGatewayOutputShow(
	scope: NativeCommandScope,
	request: NonNullable<ReturnType<typeof parseOutputShow>>,
) {
	const ctx = nativeContext(scope);
	process.stdout.write(
		await showOutput(
			(callable, input) => callConfiguredNativeTool(ctx, callable, input),
			request,
			(message) => process.stderr.write(message),
		),
	);
}
