import {
	callError,
	type RunCallHandlers,
	type RunReply,
	type WatchCommand,
	type WorkerMessage,
} from "./lane-lease-protocol";
import type { LeaseReceipt, LeaseWatch } from "./lane-leases";
import { serveRunCalls } from "./lane-run-calls";
import { isAttemptRefusal, isMissingAgentSession } from "./lease-renewer";

export function serveLeaseWatches(watch: LeaseWatch, calls?: RunCallHandlers) {
	const watches = new Map<
		number,
		{ receipt: LeaseReceipt; watch: ReturnType<LeaseWatch> }
	>();
	const runs = calls ? serveRunCalls(calls) : undefined;
	const lost = (id: number, missingSession = false) => {
		const entry = watches.get(id);
		if (!entry) return;
		watches.delete(id);
		entry.receipt.leaseRejected = true;
		entry.watch.stop();
		// A restored session can use the same Attempt again. Only a rejected
		// fence permanently blocks queued step writes for that identity.
		if (!missingSession) runs?.reject(entry.receipt);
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
								if (entry.receipt.attemptId === message.run.receipt.attemptId)
									lost(id, isMissingAgentSession(error));
					},
				);
			return;
		}
		const { id } = message;
		if ("watch" in message) {
			watches.set(id, {
				receipt: message.watch.receipt,
				watch: watch(message.watch, (event) => {
					if (event.kind === "lost") lost(id, event.missingSession);
					else if (process.connected) process.send?.({ id, event });
				}),
			});
		} else if ("update" in message) {
			watches.get(id)?.watch.update(message.update);
		} else if (message.rejected) {
			lost(id);
		} else {
			watches.get(id)?.watch.stop();
			watches.delete(id);
		}
	});
	process.on("disconnect", () => process.exit(0));
	process.send?.({ ready: true } satisfies WorkerMessage);
}
