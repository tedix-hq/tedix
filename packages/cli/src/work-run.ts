import { spawn } from "node:child_process";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { errorText } from "./format-trace-inspect";
import { createLeaseRenewer, isAttemptConflict } from "./lease-renewer";
import { withSession, workAttemptKey } from "./work-identity";
import { workStart } from "./work-run-control";
import { workComplete, workSettle } from "./work-settlement";
import { boardCall } from "./work-native";
import { nativeCommands } from "./work-native-catalog";
import { resolveWorkItemId } from "./work-item-id";
import {
	recordAttemptHeld,
	sessionRunnerSample,
} from "./session-attempt-usage";
import { fail } from "./work-output";
import type { WorkContext } from "./work";

export async function workRun(ctx: WorkContext, id: string): Promise<number> {
	const argv = ctx.work.command;
	if (!id || !argv?.[0])
		throw new Error("work run requires <id> -- <command> [args...]");
	id = await resolveWorkItemId(ctx, id);
	const results: unknown[] = [];
	const startContext = ctx.json
		? { ...ctx, onJsonSuccess: (value: unknown) => results.push(value) }
		: ctx;
	nativeCommands.set(startContext, nativeCommands.get(ctx)!);
	let startedAttemptId: string | undefined;
	let serverSession: string | undefined;
	let expiresAt = NaN;
	const started = await workStart(startContext, id, (attempt) => {
		startedAttemptId = attempt.id;
		serverSession = attempt.externalSessionKey;
		expiresAt =
			typeof attempt.expiresAt === "string"
				? Date.parse(attempt.expiresAt)
				: NaN;
	});
	if (started) return started;
	const attemptId = startedAttemptId;
	if (!attemptId) throw new Error("Start returned no attempt fence");
	const attemptKey = workAttemptKey(ctx, id, serverSession);
	let interrupted = ctx.signal?.aborted ?? false;
	let failure: string | undefined;
	let child: ReturnType<typeof spawn> | undefined;
	let killTimer: ReturnType<typeof setTimeout> | undefined;
	let finished = false;
	let thrown: unknown;
	const stop = (signal: NodeJS.Signals) => {
		if (!child?.pid) return;
		try {
			if (process.platform === "win32") child.kill(signal);
			else process.kill(-child.pid, signal);
		} catch (error) {
			if (!isRecord(error) || error.code !== "ESRCH") throw error;
		}
	};
	const loseLease = (reason: string) => {
		failure = reason;
		if (!finished) stop("SIGKILL");
	};
	const resetDeadline = () => {
		// Each renewal and settlement gets its own bounded transport budget.
		nativeCommands.get(ctx)!.deadlineAt =
			Date.now() + ctx.client.getTimeoutMs();
	};
	const renewer = createLeaseRenewer({
		expiresAt:
			Number.isFinite(expiresAt) && expiresAt > Date.now()
				? expiresAt
				: undefined,
		onLost: () => loseLease("Attempt lease expired during renewal"),
		step: async () => {
			if (finished || interrupted || failure) return { kind: "stop" };
			if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
				loseLease("Attempt has no confirmed future lease");
				return { kind: "stop" };
			}
			resetDeadline();
			try {
				const result = await boardCall(
					ctx,
					"work.heartbeat_work_attempt",
					withSession(ctx, {
						id,
						attemptId,
						...(await sessionRunnerSample(ctx.work.session, attemptId)),
					}),
				);
				// A conflict arriving after the child exits still rules out settlement.
				const conflict = result.error && isAttemptConflict(result.error);
				if (!conflict && (finished || interrupted || failure))
					return { kind: "stop" };
				if (result.error) {
					loseLease(`Attempt renewal refused: ${result.error.message}`);
					if (conflict) ctx.attemptStore.remove(attemptKey, attemptId);
					return { kind: "stop" };
				}
				const renewedExpiry =
					isRecord(result.value) && typeof result.value.expiresAt === "string"
						? Date.parse(result.value.expiresAt)
						: NaN;
				if (!Number.isFinite(renewedExpiry)) {
					loseLease("Attempt has no confirmed future lease");
					return { kind: "stop" };
				}
				expiresAt = renewedExpiry;
				recordAttemptHeld(ctx.work.session, {
					attemptId,
					expiresAt: new Date(renewedExpiry).toISOString(),
				});
				return { kind: "renewed", expiresAt: renewedExpiry };
			} catch (error) {
				thrown = error;
				return { kind: "stop" };
			}
		},
	});
	const onAbort = () => {
		interrupted = true;
		renewer.stop();
		stop("SIGINT");
		killTimer = setTimeout(() => stop("SIGKILL"), 1_000);
	};
	ctx.signal?.addEventListener("abort", onAbort, { once: true });
	let exitCode = 130;
	let reason = "Command interrupted";
	try {
		if (!interrupted) {
			if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
				loseLease("Attempt has no confirmed future lease");
			} else {
				child = spawn(argv[0], argv.slice(1), {
					stdio: ctx.json ? ["inherit", 2, "inherit"] : "inherit",
					detached: process.platform !== "win32",
				});
				const result = await new Promise<{ code: number; reason: string }>(
					(resolve) => {
						child!.once("error", (error) =>
							resolve({ code: 1, reason: errorText(error) }),
						);
						child!.once("close", (code, signal) =>
							resolve({
								code: code ?? 1,
								reason: signal
									? `Command stopped by ${signal}`
									: `Command exited with code ${code}`,
							}),
						);
					},
				);
				exitCode = result.code;
				reason = result.reason;
			}
		}
	} finally {
		finished = true;
		renewer.stop();
		clearTimeout(killTimer);
		if (interrupted) stop("SIGKILL");
		ctx.signal?.removeEventListener("abort", onAbort);
	}
	// Do not race settlement against a heartbeat already in flight.
	await renewer.done;
	if (thrown !== undefined) throw thrown;
	if (failure) {
		return fail(
			{ ...ctx, errorWorkItemId: id },
			{ reason: "lease_lost", message: failure },
			failure,
		);
	}
	resetDeadline();
	const outcome = interrupted
		? "cancelled"
		: exitCode === 0
			? "succeeded"
			: "failed";
	const settlementContext: WorkContext = {
		...startContext,
		// Cancellation must still reach the server after the command was aborted.
		signal: undefined,
		work: {
			...ctx.work,
			outcome,
			note: interrupted
				? "Command interrupted"
				: exitCode === 0
					? (ctx.work.note ?? reason)
					: reason,
		},
	};
	nativeCommands.set(settlementContext, nativeCommands.get(ctx)!);
	const settled = await workSettle(
		settlementContext,
		id,
		attemptId,
		attemptKey,
	);
	if (settled) return settled;
	if (!interrupted && exitCode === 0) {
		resetDeadline();
		const completed = await workComplete(settlementContext, id);
		if (completed) return completed;
	}
	const code = interrupted ? 130 : exitCode;
	if (ctx.json) {
		const [start, settlement, completion] = results;
		console.log(
			JSON.stringify({ start, settlement, completion, exitCode: code }),
		);
	}
	return code;
}
