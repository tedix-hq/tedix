import {
	channelUsage,
	runCodexEventChannel,
	runEventChannel,
} from "./event-channel";
import {
	parseChannelFilters,
	planSubscriptions,
} from "./event-channel-filters";
import type { TedixHomeClient } from "./home-client";
import { looksLikeUuid, type CliOptions } from "./shared";
import { resolveThreadOrganizationId } from "./thread-organization";

export async function runChannelCommand(
	client: TedixHomeClient,
	options: CliOptions,
	signal: AbortSignal,
) {
	// stdout belongs to the MCP stdio transport from here on.
	const [host, ...eventNames] = (options.prompt ?? "")
		.trim()
		.split(/\s+/)
		.filter(Boolean);
	const filters = parseChannelFilters(options.flowParam);
	const subscriptionsFor =
		(requested: string[], agentSessionKey?: string) => async () =>
			planSubscriptions({
				agentSessionKey,
				listResult: await client.rawRequest("events/list"),
				organizationId: await resolveThreadOrganizationId(client),
				requested,
				filters,
			});
	if (host === "codex") {
		const [thread, ...codexEvents] = eventNames;
		if (!thread || !looksLikeUuid(thread)) throw new Error(channelUsage());
		const { codexDriver } = await import("./supervise-drivers");
		await runCodexEventChannel({
			client: client,
			resolveSubscriptions: subscriptionsFor(
				codexEvents,
				`codex:${thread}:owner-host`,
			),
			driver: codexDriver(process.env),
			thread,
			cwd: process.cwd(),
			signal,
			log: (line) => console.error(line),
		});
		return;
	}
	if (host !== "claude") throw new Error(channelUsage());
	const claudeSession = process.env.CLAUDE_CODE_SESSION_ID?.trim();
	await runEventChannel({
		client: client,
		resolveSubscriptions: subscriptionsFor(
			eventNames,
			claudeSession ? `claude-code:${claudeSession}:owner-host` : undefined,
		),
		io: {
			input: process.stdin,
			write: (line) => process.stdout.write(`${line}\n`),
			log: (line) => console.error(line),
		},
		signal,
	});
}
