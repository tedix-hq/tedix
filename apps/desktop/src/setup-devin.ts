import { TEDIX_DEVIN_OAUTH_CLIENT_ID } from "@tedix/auth/oauth-client-registration";
import { CONNECT_URL } from "./cli-profiles";
import { readSetupList } from "./setup-list";
import { must } from "./setup-runtime";
import { run } from "./shell";

async function hasDevinConnection(command: string): Promise<boolean> {
	const output = await must(
		run(command, ["mcp", "list", "--json"], { timeoutMs: 45_000 }),
	);
	const servers = readSetupList<{
		name: string;
		enabled: boolean;
		url?: string;
	}>(output, "Devin");
	const existing = servers.find((server) => server.name === "tedix");
	if (existing) {
		if (existing.url !== CONNECT_URL || !existing.enabled)
			throw new Error(
				"Devin already has a different or disabled Tedix connection. Review it in Devin.",
			);
		return true;
	}
	return false;
}

export async function prepareDevinConnection(command: string): Promise<void> {
	if (await hasDevinConnection(command)) return;
	await must(
		run(
			command,
			[
				"mcp",
				"add",
				"--scope",
				"user",
				"--oauth-client-id",
				TEDIX_DEVIN_OAUTH_CLIENT_ID,
				"tedix",
				CONNECT_URL,
			],
			{ timeoutMs: 45_000 },
		),
	);
}
