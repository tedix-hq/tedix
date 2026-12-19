import { isLeanContextSession } from "@tedix/api-contract/utils/runtime-identity";
import type { ArtifactsPushReceipt } from "./artifacts-git";
import type { RecentTurn } from "./bridge-turn-input";
import type { RuntimeMemoryHost } from "./runtime-memory";
import {
	commitDailyLogEntries,
	type DailyLogBatch,
	type DailyLogEntry,
	utcDateSlug,
} from "./workspace";

export const DAILY_LOG_QUEUE_CAP = 500;
export const DAILY_LOG_FLUSH_BATCH = 50;
const DAILY_QUEUE_PREFIX = "memory:daily:entry:";
const PENDING_PUSH = "runtime-admission-artifacts-pending";
const MAX_ENTRY_CHARS = 4000;
type DailyQueueHost = Pick<RuntimeMemoryHost, "ctx" | "state" | "setState">;
export interface DailyQueueRow {
	key: string;
	entry: DailyLogEntry;
}
interface PendingDailyPush {
	runId: string;
	snapshot: DailyLogEntry[];
	keys?: string[];
	stage: string;
}
function boundedEntry(entry: DailyLogEntry): DailyLogEntry {
	return {
		...entry,
		content:
			entry.content.length <= MAX_ENTRY_CHARS
				? entry.content
				: entry.content.slice(0, MAX_ENTRY_CHARS) +
					"\n[entry excerpt; remaining text retained in the conversation ledger]",
	};
}
function queueRows(host: DailyQueueHost): DailyQueueRow[] {
	return [
		...host.ctx.storage.kv.list<DailyLogEntry>({ prefix: DAILY_QUEUE_PREFIX }),
	]
		.map(([key, entry]) => ({ key, entry }))
		.sort((a, b) => a.entry.ts - b.entry.ts || a.key.localeCompare(b.key));
}
function appendQueue(host: DailyQueueHost, entries: DailyLogEntry[]): void {
	const kv = host.ctx.storage.kv;
	let sequence = kv.get<number>("memory:daily:sequence") ?? 0;
	for (const entry of entries)
		kv.put(
			`${DAILY_QUEUE_PREFIX}${String(++sequence).padStart(16, "0")}`,
			boundedEntry(entry),
		);
	kv.put("memory:daily:sequence", sequence);
	const rows = queueRows(host);
	if (rows.length <= DAILY_LOG_QUEUE_CAP) return;
	if (!kv.get("memory:daily:cap-warning")) {
		console.warn({
			event: "tedi.memory.daily_queue_capped",
			pending: rows.length,
			cap: DAILY_LOG_QUEUE_CAP,
		});
		kv.put("memory:daily:cap-warning", true);
	}
	// A push snapshot is immutable until its remote result has been reconciled.
	const pending = kv.get<PendingDailyPush>(PENDING_PUSH);
	const protectedKeys = new Set(pending?.keys ?? []);
	const folded = rows
		.filter((row) => !protectedKeys.has(row.key))
		.slice(0, rows.length - DAILY_LOG_QUEUE_CAP + 1);
	if (folded.length < 2) return;
	const count = (kv.get<number>("memory:daily:folded") ?? 0) + folded.length;
	const excerpts = folded
		.map((r) => `${r.entry.role}: ${r.entry.content.slice(0, 120)}`)
		.join("\n")
		.slice(-3000);
	for (const row of folded) kv.delete(row.key);
	kv.put(folded[0]!.key, {
		ts: folded[0]!.entry.ts,
		role: "assistant",
		turnId: `folded-${sequence}`,
		content: `[Daily log summary: ${count} queue rows folded; excerpts only. Full turns remain in the conversation ledger.]\n${excerpts}`,
	} satisfies DailyLogEntry);
	kv.put("memory:daily:folded", count);
}
/** Atomically migrate legacy Agent state; every subsequent enqueue touches only DO KV. */
export function readDailyLogQueue(host: DailyQueueHost): DailyQueueRow[] {
	if (host.state.pendingDailyEntries?.length)
		host.ctx.storage.transactionSync(() => {
			appendQueue(host, host.state.pendingDailyEntries);
			host.setState({ ...host.state, pendingDailyEntries: [] });
		});
	return queueRows(host);
}
export function dailyLogHasWork(host: DailyQueueHost): boolean {
	return Boolean(
		host.state.pendingDailyEntries?.length ||
		host.ctx.storage.kv.get(PENDING_PUSH) ||
		[...host.ctx.storage.kv.list({ prefix: DAILY_QUEUE_PREFIX, limit: 1 })]
			.length ||
		[
			...host.ctx.storage.kv.list<{ completed?: boolean }>({
				prefix: "workflow-image-cleanup:",
			}),
		].some(([, row]) => !row.completed),
	);
}
export function enqueueDailyLogPair(
	this: RuntimeMemoryHost,
	user: RecentTurn,
	assistant: RecentTurn,
): void {
	if (isLeanContextSession(user.sessionKey)) return;
	readDailyLogQueue(this);
	const turnId = `${user.ts}-${assistant.ts}`;
	this.ctx.storage.transactionSync(() =>
		appendQueue(this, [
			{ ts: user.ts, role: "user", content: user.content, turnId },
			{
				ts: assistant.ts,
				role: "assistant",
				content: assistant.content,
				turnId,
			},
		]),
	);
}
function dailyBatches(entries: DailyLogEntry[]): DailyLogBatch[] {
	const byDate = new Map<string, DailyLogEntry[]>();
	for (const entry of entries) {
		const date = utcDateSlug(entry.ts);
		const batch = byDate.get(date) ?? [];
		batch.push(entry);
		byDate.set(date, batch);
	}
	return [...byDate].map(([date, entries]) => ({ date, entries }));
}
function acknowledgeDailyPush(
	host: RuntimeMemoryHost,
	pending: PendingDailyPush,
	receipt: unknown,
	remaining?: PendingDailyPush,
): void {
	host.ctx.storage.transactionSync(() => {
		const kv = host.ctx.storage.kv;
		kv.put(`runtime-admission-artifacts:${pending.runId}`, {
			pushReceipt: receipt,
			snapshot: pending.snapshot,
			complete: !remaining,
		});
		const ids = new Set(
			pending.snapshot.map((e) => `${e.ts}|${e.role}|${e.turnId}`),
		);
		for (const row of queueRows(host))
			if (
				pending.keys
					? pending.keys.includes(row.key)
					: ids.has(`${row.entry.ts}|${row.entry.role}|${row.entry.turnId}`)
			)
				kv.delete(row.key);
		const recent = kv.get<DailyLogEntry[]>("memory:daily:recent") ?? [];
		kv.put(
			"memory:daily:recent",
			[...recent, ...pending.snapshot.map(boundedEntry)].slice(-100),
		);
		kv.put("memory:daily:lastFlushAt", new Date().toISOString());
		kv.delete("memory:daily:lastFlushError");
		if (remaining) kv.put(PENDING_PUSH, remaining);
		else {
			kv.delete(PENDING_PUSH);
			kv.put(`memory:maintenance:result:${pending.runId}`, {
				task: "isolate-daily-log-flush",
				receipt,
			});
		}
	});
}
/** One bounded batch per admitted alarm. Remote reads recover lost push acknowledgments. */
export async function onDailyLogFlush(
	this: RuntimeMemoryHost,
	admittedRunId?: string,
): Promise<ArtifactsPushReceipt | null> {
	const run = async (): Promise<ArtifactsPushReceipt | null> => {
		if (!admittedRunId)
			throw new Error(
				"Daily logs require an original admitted maintenance operation",
			);
		await this.assertChatTurnActive(admittedRunId);
		readDailyLogQueue(this);
		if (this.ctx.storage.kv.get(`memory:maintenance:result:${admittedRunId}`))
			return null;
		await this.ensureIdentity();
		const { tediId, slug } = this.state;
		if (!tediId) throw new Error("Maintenance tedi identity is missing");
		if (!this.env.ARTIFACTS)
			throw new Error("Maintenance Artifacts binding is unavailable");
		const prior = this.ctx.storage.kv.get<PendingDailyPush>(PENDING_PUSH);
		if (prior) {
			await this.runtimeAdmission()?.assertOriginalClaim({
				runId: prior.runId,
			});
			const journal = this.ctx.storage.kv.get<{
				pushReceipt: ArtifactsPushReceipt;
				complete?: boolean;
			}>(`runtime-admission-artifacts:${prior.runId}`);
			if (journal?.pushReceipt && journal.complete !== false)
				acknowledgeDailyPush(this, prior, journal.pushReceipt);
			else {
				const { readFileFromRepo } = await import("./artifacts-git-read");
				const { formatDailyLogEntry } = await import("./artifacts-contract");
				const artifacts = this.admittedEffectPort(
					this.env.ARTIFACTS,
					prior.runId,
				);
				// Read the exact remote blocks before releasing the fence. If only some
				// dates landed, retain only the missing entries and retry their original run.
				const firstDate = utcDateSlug(prior.snapshot[0]!.ts);
				const chunk = prior.snapshot
					.slice(0, DAILY_LOG_FLUSH_BATCH)
					.filter((e) => utcDateSlug(e.ts) === firstDate);
				const processed = new Set(chunk);
				const rest = prior.snapshot.filter((e) => !processed.has(e));
				const chunkKeys = prior.keys?.filter((_, i) =>
					processed.has(prior.snapshot[i]!),
				);
				const restKeys = prior.keys?.filter(
					(_, i) => !processed.has(prior.snapshot[i]!),
				);
				const confirmed = {
					...prior,
					snapshot: chunk,
					...(chunkKeys ? { keys: chunkKeys } : {}),
				};
				const remaining = rest.length
					? {
							...prior,
							snapshot: rest,
							...(restKeys ? { keys: restKeys } : {}),
						}
					: undefined;
				const missing: DailyLogEntry[] = [];
				for (const batch of dailyBatches(chunk)) {
					const remote = await readFileFromRepo(
						artifacts,
						this.env.CF_ACCOUNT_ID,
						"tedix-prod",
						tediId,
						slug || tediId,
						`workspace/daily/${batch.date}.md`,
						() => this.assertChatTurnActive(prior.runId),
					);
					for (const entry of batch.entries)
						if (!remote?.includes(formatDailyLogEntry(entry)))
							missing.push(entry);
				}
				if (missing.length) {
					await this.assertChatTurnActive(prior.runId);
					const receipt = await commitDailyLogEntries(artifacts, {
						assertReady: () => this.assertChatTurnActive(prior.runId),
						accountId: this.env.CF_ACCOUNT_ID,
						namespace: "tedix-prod",
						tediId,
						slug: slug || tediId,
						batches: dailyBatches(missing),
					});
					if (!receipt)
						throw new Error("Artifacts push acknowledgment is missing");
					acknowledgeDailyPush(this, confirmed, receipt, remaining);
				} else
					acknowledgeDailyPush(
						this,
						confirmed,
						{ reconciled: true, source: "remote-daily-log-blocks" },
						remaining,
					);
				if (remaining)
					throw new Error("Daily log push reconciliation remains pending");
			}
		}
		const rows = readDailyLogQueue(this).slice(0, DAILY_LOG_FLUSH_BATCH);
		if (!rows.length) return null;
		// Limit each alarm to one date (one remote file read plus one push).
		const date = utcDateSlug(rows[0]!.entry.ts);
		const batch = rows.filter((r) => utcDateSlug(r.entry.ts) === date);
		const pending: PendingDailyPush = {
			runId: admittedRunId,
			snapshot: batch.map((r) => r.entry),
			keys: batch.map((r) => r.key),
			stage: "running",
		};
		await this.ctx.storage.put(PENDING_PUSH, pending);
		const artifacts = this.admittedEffectPort(
			this.env.ARTIFACTS,
			admittedRunId,
		);
		const receipt = await commitDailyLogEntries(artifacts, {
			assertReady: () => this.assertChatTurnActive(admittedRunId),
			accountId: this.env.CF_ACCOUNT_ID,
			namespace: "tedix-prod",
			tediId,
			slug: slug || tediId,
			batches: dailyBatches(pending.snapshot),
		});
		if (!receipt) throw new Error("Artifacts push acknowledgment is missing");
		await this.runtimeAdmission()?.assertOriginalClaim({
			runId: admittedRunId,
		});
		acknowledgeDailyPush(this, pending, receipt);
		return receipt;
	};
	const next = this.dailyLogWriteLock.then(run, run).catch((error) => {
		this.ctx.storage.kv.put(
			"memory:daily:lastFlushError",
			error instanceof Error ? error.message : String(error),
		);
		throw error;
	});
	this.dailyLogWriteLock = next.then(
		() => undefined,
		() => undefined,
	);
	return next;
}
