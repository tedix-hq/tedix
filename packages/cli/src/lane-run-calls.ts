import { CliReadError } from "./hooks/cli-json-read";
import type {
	RunCall,
	RunCallHandlers,
	RunIdentity,
} from "./lane-lease-protocol";
import type { LeaseReceipt } from "./lane-leases";
import { isAttemptRefusal, isMissingAgentSession } from "./lease-renewer";

/** How long the worker keeps an idle run's gateway connection. */
const RUN_CONNECTION_IDLE_MS = 10 * 60_000;
/** How long a refused run stays refused; no Attempt lease outlives it. */
const REJECTED_RUN_RETENTION_MS = 24 * 60 * 60_000;

/**
 * Run step sends and inspection reports in this worker instead of the
 * dispatcher's own process: a dispatcher busy with many runs read the
 * gateway's answers too late, and the call deadline elapsed after the
 * server had already answered.
 */
export function serveRunCalls(
	calls: RunCallHandlers,
	clock: () => number = () => performance.now(),
) {
	// Connections are cached per receipt object; keep one per admitted run.
	const receipts = new Map<string, { receipt: LeaseReceipt; at: number }>();
	// A refused run stays refused after its idle connection is dropped, until
	// its Attempt lease could no longer be live.
	const rejected = new Map<string, number>();
	// A run's step sends go one at a time: a send the dispatcher gave up on
	// still finishes before its replay, which the server then deduplicates.
	const stepSends = new Map<string, Promise<unknown>>();
	const keyFor = (identity: RunIdentity) =>
		JSON.stringify([
			identity.itemId,
			identity.attemptId,
			identity.session,
			identity.executorKey,
		]);
	// Both maps refresh in insertion order, so only the expired prefix needs a scan.
	const prune = (now: number) => {
		for (const [oldest, entry] of receipts) {
			if (now - entry.at <= RUN_CONNECTION_IDLE_MS) break;
			receipts.delete(oldest);
		}
		for (const [oldest, at] of rejected) {
			if (now - at <= REJECTED_RUN_RETENTION_MS) break;
			rejected.delete(oldest);
		}
	};
	const receiptFor = (key: string, identity: RunIdentity) => {
		const now = clock();
		prune(now);
		const receipt: LeaseReceipt = receipts.get(key)?.receipt ?? { ...identity };
		if (rejected.has(key)) receipt.leaseRejected = true;
		receipts.delete(key);
		receipts.set(key, { receipt, at: now });
		return receipt;
	};
	const reject = (identity: RunIdentity) => {
		const key = keyFor(identity);
		rejected.delete(key);
		rejected.set(key, clock());
		const cached = receipts.get(key);
		if (cached) cached.receipt.leaseRejected = true;
	};
	const refused = () =>
		new CliReadError("Attempt lease expired", "INVALID_LEASE");
	const runCall = async (run: RunCall): Promise<unknown> => {
		const key = keyFor(run.receipt);
		prune(clock());
		if (run.kind === "credential") {
			if (rejected.has(key)) throw refused();
			const { itemId, attemptId, session, executorKey } = run.receipt;
			if (!session || !attemptId || !executorKey)
				throw new Error("Lane credential renewal requires an admitted session");
			return calls.writeLaneCredential({
				itemId,
				attemptId,
				sessionKey: session,
				principalKey: executorKey,
				workspace: run.workspace,
				organization: run.organization,
				storeDir: run.storeDir,
			});
		}
		if (run.kind === "inspection") {
			if (rejected.has(key)) throw refused();
			return calls.reportInspection(receiptFor(key, run.receipt), run.input);
		}
		const send = (stepSends.get(key) ?? Promise.resolve())
			.catch(() => {})
			.then(async () => {
				if (rejected.has(key)) throw refused();
				const receipt = receiptFor(key, run.receipt);
				try {
					return await calls.sendSteps(
						receipt,
						run.steps,
						run.appliedMessageIds,
					);
				} catch (error) {
					if (isAttemptRefusal(error, "step") && !isMissingAgentSession(error))
						reject(run.receipt);
					throw error;
				}
			});
		stepSends.set(key, send);
		try {
			return await send;
		} finally {
			if (stepSends.get(key) === send) stepSends.delete(key);
		}
	};
	return { runCall, reject };
}
