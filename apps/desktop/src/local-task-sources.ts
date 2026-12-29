import { harnessTarget } from "./harness-target";
import { findApiKeySources, type ApiKeyProvider } from "./local-api-keys";
import type { LocalModelProvider } from "./local-model-client";
import { chatOnlyModels, discoverLocalModels } from "./local-model-scan";

type CommandSource = { label: string; command: string };
type ApiKeySource = {
	label: string;
	provider: ApiKeyProvider;
	key: string;
	model: string;
};

export type TaskSource =
	| ({ executor: "claude-code" } & CommandSource)
	| ({ executor: "codex" } & CommandSource)
	| ({ executor: "opencode" } & CommandSource)
	| ({ executor: "local-api-anthropic" } & ApiKeySource)
	| ({ executor: "local-api-openai" } & ApiKeySource)
	| {
			executor: "local-model";
			label: string;
			provider: LocalModelProvider;
			port: number;
			model: string;
	  }
	/** A chat in the folder's workspace, on the model chosen for chats. */
	| { executor: "tedi"; label: string; model: string; chatOnly: boolean };

export async function findModelServer(
	preferred: string | undefined,
	discovered?: Awaited<ReturnType<typeof discoverLocalModels>>,
) {
	const servers = (discovered ?? (await discoverLocalModels())).filter(
		({ ids }) => ids.length,
	);
	const preferredServer = servers.find(({ provider, port, ids }) =>
		ids.some((id) => `${provider}:${port}:${id}` === preferred),
	);
	// Accepted local-model tasks must not switch servers when a saved model disappears.
	const server = preferred ? preferredServer : servers[0];
	if (!server) return null;
	const { port, provider, label, ids } = server;
	const chatOnly = await chatOnlyModels(server);
	const first =
		ids.find((id) => `${provider}:${port}:${id}` === preferred) ??
		ids.find((id) => !chatOnly.has(id)) ??
		ids[0]!;
	return {
		provider,
		label,
		port,
		ids: [first, ...ids.filter((id) => id !== first)].slice(0, 256),
		/** Whether the first one can chat but not do tasks. */
		chatOnly: chatOnly.has(first),
	};
}

/** The agents on this Mac that can run the folder's tasks. */
export async function taskSources(
	server: Awaited<ReturnType<typeof findModelServer>>,
	/** The model chats use; without one, Tedi's tasks wait. */
	chatModel?: string,
): Promise<TaskSource[]> {
	const sources: TaskSource[] = [];
	const model = server?.ids[0];
	if (server && model)
		sources.push({
			executor: "local-model",
			label: `${model.slice(0, 80)} in ${server.label}`,
			provider: server.provider,
			port: server.port,
			model,
		});
	if (chatModel)
		sources.push({
			executor: "tedi",
			label: "Tedi",
			model: chatModel,
			chatOnly: server?.ids[0] === chatModel && server.chatOnly,
		});
	sources.push(...installedTaskSources(), ...(await findApiKeySources()));
	return sources;
}

/** Recheck installed executables without probing model servers or Keychain. */
export function installedTaskSources(): TaskSource[] {
	const sources: TaskSource[] = [];
	for (const [host, executor, label] of [
		["claude", "claude-code", "Claude Code"],
		["codex", "codex", "Codex"],
		["opencode", "opencode", "OpenCode"],
	] as const) {
		const { command } = harnessTarget(host);
		if (command)
			sources.push({ executor, label: `${label} on this Mac`, command });
	}
	return sources;
}
