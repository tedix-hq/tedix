import { join, resolve } from "node:path";
import { app } from "electron";
import { readSetupList } from "./setup-list";
import { must } from "./setup-runtime";
import { run } from "./shell";

export async function installDesktopPlugin(
	host: "claude" | "codex",
	command: string,
	options: Parameters<typeof run>[2],
): Promise<void> {
	const directory = app.isPackaged
		? join(process.resourcesPath, "tedix-plugin", host)
		: join(app.getAppPath(), "out", "tedix-plugin", host);
	const marketplace = host === "codex" ? "tedix-repo" : "tedix";
	const output = await must(
		run(command, ["plugin", "marketplace", "list", "--json"], {
			timeoutMs: 30_000,
		}),
	);
	const entries = readSetupList<{
		name: string;
		marketplaceSource?: { sourceType?: string; source?: string };
		source?: string;
		path?: string;
	}>(
		output,
		host === "codex" ? "Codex" : "Claude Code",
		host === "codex" ? "marketplaces" : undefined,
	);
	const existing = entries.find((entry) => entry.name === marketplace);
	if (existing) {
		const source =
			host === "codex"
				? existing.marketplaceSource?.sourceType === "local" &&
					existing.marketplaceSource.source
				: existing.source === "directory" && existing.path;
		if (typeof source !== "string" || resolve(source) !== directory)
			throw new Error(
				"A different Tedix plugin source is configured. Review it in the app before trying again.",
			);
	} else {
		await must(
			run(command, ["plugin", "marketplace", "add", directory], options),
		);
	}
	const plugin = `tedix@${marketplace}`;
	const install =
		host === "codex"
			? ["plugin", "add", plugin]
			: ["plugin", "install", plugin, "--scope", "user"];
	await must(run(command, install, options));
}
