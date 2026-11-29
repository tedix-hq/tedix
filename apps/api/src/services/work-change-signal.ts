/**
 * Push signals for `workItems.wait`: one Durable Object per organization and
 * Work Item, hosted by the `MACHINE_CONNECTIONS` binding under names that
 * cannot collide with a machine's (`work-change:<org>:<item>`).
 *
 * A waiter opens a socket to the object before it reads, then sleeps until
 * the object relays an announcement. Writers note their Work Items through
 * `@tedix/db/core-store/work-change`; once their scope settles, this Worker's
 * sink announces each one. The signal carries no data: the waiter always
 * reads the database for what changed, so a lost or extra signal can delay a
 * change or cost a read, never alter a result.
 *
 * Loaded at Worker startup by the entrypoint and the Durable Object, so it
 * imports nothing heavy.
 */
import type { WorkItemChange } from "@tedix/db/core-store/work-change";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { MachineConnectionDO } from "./machine-connection-do";

export const WORK_CHANGE_SUBSCRIBE_HEADER = "X-Tedix-Work-Change";
export const WORK_CHANGE_TAG = "work-change";
export const WORK_CHANGE_MESSAGE = "changed";

type SignalEnv = {
	MACHINE_CONNECTIONS?: DurableObjectNamespace<MachineConnectionDO>;
};

function signalStub(env: unknown, change: WorkItemChange) {
	const namespace = (env as SignalEnv).MACHINE_CONNECTIONS;
	if (!namespace) return null;
	return durableObjectStubByName(
		namespace,
		env,
		`work-change:${change.orgId}:${change.workItemId}`,
	);
}

/** Announce settled writes; a failed announcement only delays a waiter. */
export function announceWorkItemChanges(
	env: unknown,
	changes: WorkItemChange[],
	waitUntil: (promise: Promise<unknown>) => void,
): void {
	for (const change of changes) {
		const stub = signalStub(env, change);
		if (!stub) return;
		waitUntil(stub.announceWorkChange().catch(() => undefined));
	}
}

export type WorkChangeWake = "changed" | "closed" | "timeout";

/** The waiter's end of a hibernated socket to one Work Item's object. */
export class WorkChangeSubscription {
	#announced = false;
	#closed = false;
	#wake?: () => void;
	readonly #socket: WebSocket;

	constructor(socket: WebSocket) {
		this.#socket = socket;
		socket.addEventListener("message", () => {
			this.#announced = true;
			this.#wake?.();
		});
		const lost = () => {
			this.#closed = true;
			this.#wake?.();
		};
		socket.addEventListener("close", lost);
		socket.addEventListener("error", lost);
	}

	/**
	 * "changed" when a write was announced since the previous call (including
	 * before this one started), "closed" when the object went away, otherwise
	 * "timeout" after `ms`. Rejects with the abort reason.
	 */
	next(ms: number, signal?: AbortSignal): Promise<WorkChangeWake> {
		return new Promise<WorkChangeWake>((resolve, reject) => {
			const settle = () => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", abort);
				this.#wake = undefined;
				if (this.#announced) {
					this.#announced = false;
					resolve("changed");
				} else resolve(this.#closed ? "closed" : "timeout");
			};
			const abort = () => {
				clearTimeout(timer);
				this.#wake = undefined;
				reject(signal?.reason);
			};
			const timer = setTimeout(settle, ms);
			if (signal?.aborted) return abort();
			signal?.addEventListener("abort", abort, { once: true });
			this.#wake = settle;
			if (this.#announced || this.#closed) settle();
		});
	}

	close(): void {
		try {
			this.#socket.close(1000, "Wait finished");
		} catch {
			// Already closed.
		}
	}
}

/**
 * Subscribe before reading. Null when this installation has no binding or the
 * object cannot be reached; the caller then polls.
 */
export async function subscribeToWorkItemChanges(
	env: unknown,
	change: WorkItemChange,
): Promise<WorkChangeSubscription | null> {
	const stub = signalStub(env, change);
	if (!stub) return null;
	try {
		const response = await stub.fetch("https://work-change/subscribe", {
			headers: { Upgrade: "websocket", [WORK_CHANGE_SUBSCRIBE_HEADER]: "1" },
		});
		const socket = response.webSocket;
		if (response.status !== 101 || !socket) return null;
		socket.accept();
		return new WorkChangeSubscription(socket);
	} catch {
		return null;
	}
}
