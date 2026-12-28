import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	callError,
	type RunCallHandlers,
	type RunReply,
	type WatchCommand,
	type WorkerMessage,
} from "./lane-lease-protocol";
import type { LeaseState, LeaseWatch } from "./lane-leases";
import { serveRunCalls } from "./lane-run-calls";
import { isAttemptRefusal, isMissingAgentSession } from "./lease-renewer";
import { LEASE_BRIDGE_WINDOW_MS } from "./lane-retry-state";

type Watch = {
	state: LeaseState;
	watch: ReturnType<LeaseWatch>;
	renewedUntil?: number;
};

export function serveLeaseWatches(
	watch: LeaseWatch,
	calls?: RunCallHandlers,
	handoffCheckMs = 5_000,
) {
	const watches = new Map<number, Watch>();
	const runs = calls ? serveRunCalls(calls) : undefined;
	const startedAt = performance.timeOrigin;
	let heartbeatPath: string | undefined;
	let publishing = false;
	let publishAgain = false;
	// Publish directly from the worker even if its runner cannot read IPC.
	// The supervisor uses the mtime, and older workers read the per-Attempt
	// renewals to confirm that they can stop. Coalesce bursts of renewals.
	const publish = async () => {
		publishAgain = true;
		if (!heartbeatPath || publishing) return;
		publishing = true;
		const path = heartbeatPath;
		const temp = `${path}.${process.pid}.tmp`;
		try {
			while (publishAgain && process.connected) {
				publishAgain = false;
				const renewed = [...watches.values()].flatMap((entry) =>
					entry.state.receipt.attemptId && entry.renewedUntil !== undefined
						? [[entry.state.receipt.attemptId, entry.renewedUntil]]
						: [],
				);
				await writeFile(
					temp,
					JSON.stringify({ startedAt, renewed: Object.fromEntries(renewed) }),
					{ mode: 0o600 },
				);
				if (process.connected) await rename(temp, path);
				else await rm(temp, { force: true });
			}
		} catch {
			// A failed write must never delay or stop a lease renewal.
		} finally {
			publishing = false;
		}
	};
	const stop = (id: number) => {
		const entry = watches.get(id);
		if (!entry) return;
		watches.delete(id);
		entry.watch.stop();
		if (!process.connected && !watches.size) process.exit(0);
	};
	const lost = (id: number, missingSession = false) => {
		const entry = watches.get(id);
		if (!entry) return;
		const { receipt } = entry.state;
		receipt.leaseRejected = true;
		stop(id);
		// A restored session can use the same Attempt again. Only a rejected
		// fence permanently blocks queued step writes for that identity.
		if (!missingSession) runs?.reject(receipt);
		if (process.connected)
			process.send?.({ id, event: { kind: "lost", missingSession } });
	};
	process.on("message", (message: WatchCommand) => {
		if ("call" in message) {
			const reply = (result: RunReply) => {
				if (process.connected)
					process.send?.({ call: message.call, ...result });
			};
			if (!runs)
				reply({ error: { message: "This lane worker runs no run calls" } });
			else
				runs.runCall(message.run).then(
					(value) => reply({ value }),
					(error) => {
						reply({ error: callError(error) });
						if (message.run.kind === "steps" && isAttemptRefusal(error, "step"))
							for (const [id, entry] of watches)
								if (
									entry.state.receipt.attemptId ===
									message.run.receipt.attemptId
								)
									lost(id, isMissingAgentSession(error));
					},
				);
			return;
		}
		const { id } = message;
		if ("watch" in message) {
			const state = message.watch;
			heartbeatPath ??= state.heartbeatPath;
			const watcher = watch(state, (event) => {
				if (event.kind === "lost") lost(id, event.missingSession);
				else if (process.connected) {
					const entry = watches.get(id);
					if (entry && event.kind === "renewed")
						entry.renewedUntil = event.expiry;
					if (event.kind === "renewed" || event.kind === "confirmed")
						void publish();
					process.send?.({ id, event });
				}
			});
			watches.set(id, { state, watch: watcher });
		} else if ("update" in message) {
			watches.get(id)?.watch.update(message.update);
		} else if (message.rejected) {
			lost(id);
		} else stop(id);
	});
	process.on("disconnect", () => {
		if (!heartbeatPath || !watches.size) process.exit(0);
		const path = heartbeatPath;
		console.error(
			`Lease worker bridging ${watches.size} watches after runner exit`,
		);
		// If there is no replacement (for example the runner was disabled),
		// let the leases expire after the same window as startup recovery.
		setTimeout(() => process.exit(0), LEASE_BRIDGE_WINDOW_MS).unref();
		const checkHandoff = async () => {
			try {
				const state: unknown = JSON.parse(await readFile(path, "utf8"));
				if (
					!isRecord(state) ||
					typeof state.startedAt !== "number" ||
					state.startedAt <= startedAt ||
					!isRecord(state.renewed)
				)
					return;
				for (const [
					id,
					{
						state: { receipt },
					},
				] of watches) {
					const expiry = state.renewed[receipt.attemptId ?? ""];
					if (typeof expiry === "number" && expiry > Date.now()) stop(id);
				}
			} catch {
				// The replacement may not have published a renewal yet.
			} finally {
				setTimeout(checkHandoff, handoffCheckMs);
			}
		};
		void checkHandoff();
	});
	process.send?.({ ready: true } satisfies WorkerMessage);
}
