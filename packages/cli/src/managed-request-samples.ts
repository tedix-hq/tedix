import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import type { AgentTurnTelemetry } from "./agent-adapter";

type Sample = NonNullable<AgentTurnTelemetry["usageSamples"]>[number];

/** Use the same evidence for live settlement and recovery after expiry. */
export function managedTurnSamples(
	workItemId: string,
	cwd: string | undefined,
	{
		nativeUsageSession,
		usageSamples,
	}: Pick<AgentTurnTelemetry, "nativeUsageSession" | "usageSamples">,
	env: NodeJS.ProcessEnv = process.env,
) {
	if (!cwd || !nativeUsageSession || usageSamples?.length !== 1)
		return usageSamples;
	return (
		managedRequestSamples(
			workItemId,
			cwd,
			nativeUsageSession,
			usageSamples[0]!,
			env,
		) ?? usageSamples
	);
}

/** Only the admitted checkout's single-prompt session can replace its turn totals.
 * Select numeric counters only. Never discover sessions by date or title. */
export function managedRequestSamples(
	workItemId: string,
	cwd: string,
	sessionId: string,
	total: Sample,
	env: NodeJS.ProcessEnv = process.env,
): Sample[] | undefined {
	if (total.granularity !== "aggregate") return;
	return readRequests(workItemId, cwd, sessionId, total.model, env, total);
}

/** Live counters may lead the host's totals. Only warnings may use them. */
export function liveContextSamples(
	workItemId: string,
	cwd: string | undefined,
	sessionId: string,
	model: string,
	env: NodeJS.ProcessEnv = process.env,
) {
	if (!cwd) return;
	return readRequests(workItemId, cwd, sessionId, model, env);
}

function readRequests(
	workItemId: string,
	cwd: string,
	sessionId: string,
	model: string,
	env: NodeJS.ProcessEnv,
	total?: Sample,
): Sample[] | undefined {
	if (!/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/.test(sessionId)) return;
	const root = join(
		env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix"),
		"dispatchers",
	);
	const parts = relative(root, cwd).split(sep);
	if (
		parts.length !== 4 ||
		parts[0] === ".." ||
		parts[1] !== "runs" ||
		parts[2]?.replace(/-\d+$/, "") !== workItemId ||
		parts[3] !== "repo"
	)
		return;
	const path = join(
		env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
		"opencode",
		"opencode.db",
	);
	let db: Database | undefined;
	try {
		db = new Database(path, { readonly: true });
		const rows = db
			.query<
				{
					input: number;
					output: number;
					cached: number;
					cacheWrite: number;
					reasoning: number;
					matches: number;
				},
				[string, string, string]
			>(`
			SELECT json_extract(m.data,'$.tokens.input') AS input,
				json_extract(m.data,'$.tokens.output') AS output,
				json_extract(m.data,'$.tokens.cache.read') AS cached,
				json_extract(m.data,'$.tokens.cache.write') AS cacheWrite,
				json_extract(m.data,'$.tokens.reasoning') AS reasoning,
				(json_extract(m.data,'$.model.providerID') || '/' || json_extract(m.data,'$.model.id')) = ? AS matches
			FROM session_v2 s JOIN session_message m ON m.session_id = s.id
			WHERE s.id = ? AND s.directory = ? AND s.parent_id IS NULL AND s.fork_session_id IS NULL
				AND (SELECT count(*) FROM session_message u WHERE u.session_id = s.id AND u.type = 'user') = 1
				AND m.type = 'assistant'
			ORDER BY m.seq LIMIT 10001`)
			.all(model, sessionId, cwd);
		if (!rows.length || rows.length > 10000) return;
		const samples: Sample[] = [];
		// An assistant row can appear before its final counters are written.
		if (!total && rows.at(-1)?.input == null) rows.pop();
		for (const {
			matches,
			input,
			output,
			cached,
			cacheWrite,
			reasoning,
		} of rows) {
			if (
				!matches ||
				![input, output, cached, cacheWrite, reasoning].every(
					(n) => Number.isSafeInteger(n) && n >= 0,
				)
			)
				return;
			samples.push({
				model,
				granularity: "request",
				input: input + cached + cacheWrite,
				output: output + reasoning,
				cached,
				cacheWrite,
				reasoning,
			});
		}
		if (!total) return samples;
		for (const key of [
			"input",
			"output",
			"cached",
			"cacheWrite",
			"reasoning",
		] as const)
			if (samples.reduce((n, s) => n + s[key], 0) !== total[key]) return;
		return samples;
	} catch {
		// Missing or incompatible local receipts leave the aggregate unmodified.
		return;
	} finally {
		db?.close();
	}
}
