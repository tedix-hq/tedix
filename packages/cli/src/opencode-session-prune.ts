import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { agentProcess } from "./agent-process";
import { endedRunFolder } from "./t3-thread-archive";

/** How long after its last update a runner's OpenCode session is kept. */
export const OPENCODE_SESSION_KEPT_MS = 24 * 60 * 60_000;
const OPENCODE_DELETE_BATCH = 20;

/** The shared database every OpenCode server on this Mac writes to. */
export function sharedOpenCodeDatabase(env = process.env) {
	return join(
		env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
		"opencode",
		"opencode.db",
	);
}

const APP_CLI = "/Applications/OpenCode.app/Contents/Resources/opencode-cli";

function openCodeExecutable() {
	return Bun.which("opencode") ?? (existsSync(APP_CLI) ? APP_CLI : "opencode");
}

/**
 * Delete the OpenCode sessions of ended runner runs from the shared OpenCode
 * database. T3 runs OpenCode models through one shared server, so every runner
 * session lands in `opencode.db`, which no run removes. Only top-level
 * sessions in an ended run folder go (OpenCode deletes their children with
 * them); sessions in any other folder belong to a person and stay. Call it
 * when no run is live: each delete writes to the database that live runs use.
 */
export async function pruneOpenCodeSessions(
	database: string,
	context: Parameters<typeof endedRunFolder>[0] & { refused: Set<string> },
	options: {
		now?: number;
		keptMs?: number;
		batch?: number;
		executable?: string;
		exists?: (path: string) => boolean;
	} = {},
) {
	if (!(options.exists ?? existsSync)(database))
		return { deleted: 0, remaining: 0 };
	const { Database } = await import("bun:sqlite");
	const db = new Database(database, { readonly: true });
	let rows: { id: string; directory: string }[];
	try {
		rows = db
			.query<{ id: string; directory: string }, [number]>(
				"SELECT id, directory FROM session WHERE parent_id IS NULL AND directory LIKE '%/runs/%' AND time_updated < ? ORDER BY time_updated",
			)
			.all(
				(options.now ?? Date.now()) -
					(options.keptMs ?? OPENCODE_SESSION_KEPT_MS),
			);
	} finally {
		db.close();
	}
	const ended = endedRunFolder(context);
	const due = rows.filter(
		(row) => !context.refused.has(row.id) && ended(row.directory),
	);
	const batch = options.batch ?? OPENCODE_DELETE_BATCH;
	let deleted = 0;
	for (const row of due.slice(0, batch)) {
		const result = await agentProcess(
			options.executable ?? openCodeExecutable(),
			["session", "delete", row.id],
			{
				env: { ...process.env, OPENCODE_DISABLE_AUTOUPDATE: "true" },
				timeoutMs: 120_000,
			},
		);
		if (result.error?.code === "ENOENT") throw result.error;
		if (result.error || result.status !== 0) context.refused.add(row.id);
		else deleted++;
	}
	return { deleted, remaining: Math.max(0, due.length - batch) };
}
