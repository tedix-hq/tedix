import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

export type Ledger = "cumulative" | "messages";
type Provenance = "interactive" | "runner" | "other" | "unknown";
type CountedMessage = { bucket: number; count: number; origin: Provenance };

function tokenTotal(
	usage: { input_tokens?: number; output_tokens?: number } | undefined,
) {
	if (
		typeof usage?.input_tokens !== "number" ||
		typeof usage.output_tokens !== "number"
	)
		return undefined;
	const total = usage.input_tokens + usage.output_tokens;
	return Number.isSafeInteger(total) && total >= 0 ? total : undefined;
}

function isRunnerDirectory(cwd: unknown) {
	return (
		typeof cwd === "string" &&
		/[/\\]\.tedix[/\\](?:dispatchers|machine-workspaces)[/\\]/.test(cwd)
	);
}

function codexProvenance(meta: {
	cwd?: unknown;
	originator?: unknown;
	source?: unknown;
	thread_source?: unknown;
}): Provenance {
	if (
		meta.originator === "tedix-lane-dispatcher" ||
		isRunnerDirectory(meta.cwd)
	)
		return "runner";
	if (
		meta.source === "exec" ||
		(meta.thread_source != null && meta.thread_source !== "user") ||
		typeof meta.source === "object"
	)
		return "other";
	if (
		(meta.thread_source === "user" && meta.source === "vscode") ||
		(meta.source === "cli" && meta.originator === "codex_cli_rs")
	)
		return "interactive";
	return "unknown";
}

export async function readSubscriptionTokens(
	transcripts: Ledger,
	env: NodeJS.ProcessEnv,
	starts: number[],
	until: number,
) {
	const codex = transcripts === "cumulative";
	const attribute = starts.length > 1;
	const root = codex
		? join(env.CODEX_HOME || join(homedir(), ".codex"), "sessions")
		: join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
	const files = new Bun.Glob(codex ? "*/*/*/*.jsonl" : "**/*.jsonl");
	const tokens = starts.map(() => ({
		interactive: 0,
		runner: 0,
		other: 0,
		unknown: 0,
	}));
	const messages = new Map<string, CountedMessage>();
	for await (const path of files.scan({ cwd: root, absolute: true })) {
		if ((await stat(path)).mtimeMs < starts[0]!) continue;
		let prior = 0;
		let origin: Provenance = "unknown";
		let codexMeta = false;
		let outsideSubscription = false;
		let claudeInteractive = false;
		let claudeUnattended = false;
		const legacyTokens = starts.map(() => 0);
		const sessionMessages = new Map<string, CountedMessage>();
		for await (const line of createInterface({
			input: createReadStream(path),
			crlfDelay: Infinity,
		})) {
			const metadata =
				attribute &&
				(codex
					? line.includes('"session_meta"')
					: line.includes('"entrypoint"'));
			if (
				!metadata &&
				(codex
					? !line.includes('"token_count"') &&
						!line.includes('"token_usage_record"')
					: !line.includes('"usage"'))
			)
				continue;
			let row;
			try {
				row = JSON.parse(line);
			} catch (error) {
				if (attribute) throw error;
				continue;
			}
			if (metadata) {
				if (codex && row?.type === "session_meta" && row.payload) {
					const next = codexProvenance(row.payload);
					if (origin !== "runner" && (next === "runner" || !codexMeta))
						origin = next;
					codexMeta = true;
					if (
						row.payload.model_provider &&
						row.payload.model_provider !== "openai"
					)
						outsideSubscription = true;
				} else if (!codex && row) {
					if (isRunnerDirectory(row.cwd)) origin = "runner";
					if (
						(typeof row.entrypoint === "string" &&
							row.entrypoint.startsWith("sdk")) ||
						row.isSidechain
					)
						claudeUnattended = true;
					if (
						row.type === "user" &&
						!row.isMeta &&
						!row.toolUseResult &&
						row.origin?.kind === "human"
					)
						claudeInteractive = true;
				}
			}
			const at = Date.parse(row?.timestamp ?? row?.created_at);
			if (!Number.isFinite(at) || at > until) continue;
			let bucket = starts.length - 1;
			while (bucket >= 0 && at < starts[bucket]!) bucket--;
			if (codex) {
				if (row.type === "token_usage_record" && bucket >= 0) {
					const request = row.payload;
					const count = tokenTotal(request?.usage);
					if (typeof request?.response_id === "string" && count !== undefined)
						sessionMessages.set(request.response_id, { bucket, count, origin });
					continue;
				}
				if (row.type !== "event_msg" || row.payload?.type !== "token_count")
					continue;
				const info = row.payload.info;
				const total = tokenTotal(info?.total_token_usage);
				if (total === undefined || total === prior) continue;
				// The first reading of a resumed or forked log can include older usage.
				const delta =
					prior && total > prior
						? total - prior
						: (tokenTotal(info?.last_token_usage) ?? total);
				prior = total;
				if (bucket >= 0) legacyTokens[bucket]! += delta;
			} else if (bucket >= 0 && row.type === "assistant") {
				const id = row.message?.id;
				const usage = row.message?.usage;
				const total = tokenTotal(usage);
				if (typeof id !== "string" || total === undefined) continue;
				const count =
					total +
					(usage.cache_read_input_tokens ?? 0) +
					(usage.cache_creation_input_tokens ?? 0);
				if (Number.isSafeInteger(count) && count >= total)
					keepMessage(sessionMessages, id, { bucket, count, origin });
			}
		}
		if (codex) {
			if (outsideSubscription) continue;
			const requests = starts.map(() => 0);
			for (const { bucket, count } of sessionMessages.values())
				requests[bucket]! += count;
			// A transcript can persist both forms for the same request.
			for (const [bucket, amount] of legacyTokens.entries())
				tokens[bucket]![origin] += Math.max(amount, requests[bucket]!);
		} else {
			if (origin !== "runner")
				origin = claudeUnattended
					? "other"
					: claudeInteractive
						? "interactive"
						: "unknown";
			for (const [id, message] of sessionMessages)
				keepMessage(messages, id, { ...message, origin });
		}
	}
	for (const { bucket, count, origin } of messages.values())
		tokens[bucket]![origin] += count;
	return tokens;
}

function keepMessage(
	messages: Map<string, CountedMessage>,
	id: string,
	message: CountedMessage,
) {
	const previous = messages.get(id);
	if (!previous) {
		messages.set(id, message);
		return;
	}
	messages.set(id, {
		bucket: Math.min(previous.bucket, message.bucket),
		count: Math.max(previous.count, message.count),
		origin: previous.origin === message.origin ? message.origin : "unknown",
	});
}
