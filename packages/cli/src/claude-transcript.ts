import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { UUID } from "./hooks/hook-identifiers";

export function claudeConfigDirectory(env = process.env, cwd = process.cwd()) {
	return resolve(cwd, env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"));
}

/** Locate only this native session's transcript, without reading other sessions. */
export function claudeTranscript(
	id: string,
	configDirectory = claudeConfigDirectory(),
) {
	if (!UUID.test(id)) return undefined;
	let directories;
	try {
		directories = readdirSync(join(configDirectory, "projects"), {
			withFileTypes: true,
		});
	} catch {
		return undefined;
	}
	const matches = directories
		.filter((dir) => dir.isDirectory())
		.map((dir) => join(configDirectory, "projects", dir.name, `${id}.jsonl`))
		.filter((path) => existsSync(path));
	return matches.length === 1 ? matches[0] : undefined;
}
