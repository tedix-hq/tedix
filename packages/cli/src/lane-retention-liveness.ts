import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
	listT3Threads,
	normalizeT3ThreadId,
} from "./integrations/t3-code/t3-threads";
import { cli, recentLeaseAttempts } from "./lane-dispatch-calls";
import type { WorkAttempt } from "./lane-receipts";
import { attemptEnded } from "./lane-retry-state";
import {
	alive,
	liveReceipt,
	readReceipts,
	type EndedReceiptTime,
	type RunReceipt,
} from "./lane-retention-runs";
import { readRunnerDuties, runnerKey } from "./supervise-runner-records";

export interface RetentionReaders {
	attempt?: (
		id: string,
		attemptId: string,
	) => Promise<
		| Pick<
				WorkAttempt,
				"id" | "outcome" | "finishedAt" | "runtimeState" | "expiresAt"
		  >
		| undefined
	>;
	threads?: typeof listT3Threads;
}

/** Snapshot positive evidence, tied to the receipt that was actually checked. */
export async function readRetentionLiveness(
	runners: string[],
	env: NodeJS.ProcessEnv,
	readers: RetentionReaders = {},
) {
	const rows = runners.flatMap((runner) =>
		readReceipts(runner).flatMap((receipt) => {
			const runs = resolve(runner, "runs");
			const named = join(runs, receipt.name);
			const referenced = receipt.repo && resolve(dirname(receipt.repo));
			const runDir =
				referenced && dirname(referenced) === runs ? referenced : named;
			return existsSync(runDir) || existsSync(named)
				? [
						{
							runner,
							path: join(runner, `${receipt.name}.json`),
							receipt,
							runDir,
						},
					]
				: [];
		}),
	);
	const readThreads = readers.threads ?? listT3Threads;
	const threads = rows.some(({ receipt }) => receipt.session?.startsWith("t3:"))
		? await readThreads(undefined, true)
				.then(async (active) => [
					...active,
					...(await readThreads("archived", true)),
				])
				.catch(() => undefined)
		: undefined;
	const threadIds = new Set(threads?.map((thread) => thread.id));
	const busyIds = new Set(
		threads?.filter((thread) => thread.busy).map((thread) => thread.id),
	);
	const busyFolders = new Set(
		threads?.flatMap((thread) =>
			thread.busy && thread.worktreePath
				? [dirname(resolve(thread.worktreePath))]
				: [],
		),
	);
	const busy = (runDir: string, receipt?: RunReceipt) =>
		busyFolders.has(resolve(runDir)) ||
		(!!receipt?.session && busyIds.has(normalizeT3ThreadId(receipt.session)));

	const readScoped = (
		scope: string[],
	): NonNullable<RetentionReaders["attempt"]> => {
		const read = recentLeaseAttempts(scope, env, cli, 2);
		return async (id, attemptId) =>
			(await read(id)).find((attempt) => attempt.id === attemptId);
	};
	const explicitRead =
		readers.attempt ??
		(env.TEDIX_WORKSPACE && env.TEDIX_ORGANIZATION
			? readScoped([
					"--workspace",
					env.TEDIX_WORKSPACE,
					"--organization",
					env.TEDIX_ORGANIZATION,
				])
			: undefined);
	const enrolledReads = new Map<
		string,
		NonNullable<RetentionReaders["attempt"]>
	>();
	if (!explicitRead) {
		try {
			const byScope = new Map<
				string,
				NonNullable<RetentionReaders["attempt"]>
			>();
			for (const duty of readRunnerDuties(env)) {
				const args = [
					"--workspace",
					duty.workspace,
					"--organization",
					duty.organization,
				];
				const key = JSON.stringify(args);
				const read = byScope.get(key) ?? readScoped(args);
				byScope.set(key, read);
				enrolledReads.set(runnerKey(duty), read);
			}
		} catch {
			// An unreadable enrollment does not give the pass a scope to query.
		}
	}
	const proof = new Map<string, { receipt: RunReceipt; endedAt: number }>();
	await Promise.all(
		rows.map(async ({ runner, path, receipt, runDir }) => {
			if (!liveReceipt(receipt) || (receipt.pid && alive(receipt.pid))) return;
			if (busy(runDir, receipt)) return;
			const readAttempt = explicitRead ?? enrolledReads.get(basename(runner));
			let endedAt: number | undefined;
			if (
				threads &&
				receipt.session?.startsWith("t3:") &&
				!threadIds.has(normalizeT3ThreadId(receipt.session))
			) {
				endedAt = receipt.mtimeMs;
			} else if (receipt.attemptId && readAttempt) {
				const attempt = await readAttempt(
					receipt.name.slice(0, 36),
					receipt.attemptId,
				).catch(() => undefined);
				// An elapsed timestamp alone is not conclusive: the runner may
				// have renewed the lease since the read.
				if (
					attempt?.id === receipt.attemptId &&
					attemptEnded({ ...attempt, expiresAt: null })
				) {
					const stamp = Date.parse(
						attempt.finishedAt ??
							(attempt.runtimeState === "expired" ? attempt.expiresAt : null) ??
							"",
					);
					endedAt = Number.isFinite(stamp) ? stamp : receipt.mtimeMs;
				}
			}
			if (endedAt !== undefined) proof.set(path, { receipt, endedAt });
		}),
	);
	const endedTime: EndedReceiptTime = (path, current) => {
		const checked = proof.get(path);
		if (
			checked &&
			checked.receipt.mtimeMs === current.mtimeMs &&
			checked.receipt.phase === current.phase &&
			checked.receipt.repo === current.repo &&
			checked.receipt.pid === current.pid &&
			checked.receipt.attemptId === current.attemptId &&
			checked.receipt.session === current.session
		)
			return checked.endedAt;
	};
	return {
		endedTime,
		busy,
		canIgnoreCwd: (runDir: string, receipt?: RunReceipt) =>
			!!receipt?.session?.startsWith("t3:") &&
			threads !== undefined &&
			!busy(runDir, receipt),
	};
}
