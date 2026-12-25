/**
 * Push signals for Work Item and workspace waits. A waiter subscribes before
 * reading, then sleeps until the Durable Object relays a signal. Signals
 * carry no data. Names under MACHINE_CONNECTIONS are separate from machines
 * and the Work Item names retain their original organization scope.
 */
import { usesOrganizationStore } from "@tedix/db/queries/durable-sqlite/organization-interaction-rpc";
import type { ConversationWorkLink } from "@tedix/api-contract/schemas/workspace-work-chat";
import type { CoreChange } from "@tedix/db/core-store/work-change";
import type {
	OrganizationWorkRecordRuntime,
	WorkRecordMismatch,
} from "@tedix/db/queries/durable-sqlite/organization-work-record-rpc";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { MachineConnectionDO } from "./machine-connection-do";
import {
	WORK_CHANGE_MESSAGE,
	WORK_CHANGE_SUBSCRIBE_HEADER,
} from "./work-change-protocol";

type SignalEnv = {
	MACHINE_CONNECTIONS?: DurableObjectNamespace<MachineConnectionDO>;
};

function signalStub(env: unknown, change: CoreChange) {
	const namespace = (env as SignalEnv).MACHINE_CONNECTIONS;
	if (!namespace) return null;
	return durableObjectStubByName(
		namespace,
		env,
		"workspaceId" in change
			? `workspace-change:${change.workspaceId}`
			: "supervisorOrgId" in change
				? `supervisor-change:${change.supervisorOrgId}`
				: `work-change:${change.orgId}:${change.workItemId}`,
	);
}

export async function subscribeConversationToWork(
	env: unknown,
	link: ConversationWorkLink,
): Promise<void> {
	const stub = signalStub(env, {
		orgId: link.organizationId,
		workItemId: link.workItemId,
	});
	if (!stub) throw new Error("Work event subscriptions are unavailable");
	await stub.subscribeConversationToWork(link);
}

type WorkRecordPilotEnv = {
	WORKSPACE_RUNTIME?: Pick<
		OrganizationWorkRecordRuntime,
		"organizationWorkRecordSync"
	>;
};

/** Counts keyed `kind_reason`; row IDs and Work content stay out of the log. */
function countMismatches(mismatches: WorkRecordMismatch[]) {
	const counts: Record<string, number> = {};
	for (const { kind, reason } of mismatches) {
		const key = `${kind}_${reason}`;
		counts[key] = (counts[key] ?? 0) + 1;
	}
	return counts;
}

async function syncWorkRecord(
	runtime: NonNullable<WorkRecordPilotEnv["WORKSPACE_RUNTIME"]>,
	organizationId: string,
	workItemId: string,
) {
	try {
		const { found, mismatches } = await runtime.organizationWorkRecordSync({
			orgId: organizationId,
			workItemId,
		});
		console.info(
			JSON.stringify({
				event: "organization_work_record_synced",
				organizationId,
				workItemId,
				found,
				mismatchCount: mismatches.length,
				mismatchCounts: countMismatches(mismatches),
			}),
		);
	} catch (error) {
		console.warn(
			JSON.stringify({
				event: "organization_work_record_sync_failed",
				organizationId,
				workItemId,
				exception: safeExceptionTopology(error),
			}),
		);
	}
}

/**
 * A pilot organization's Work copy follows each committed change. A failed
 * sync leaves the shared store as the record; the next change or a parity
 * check brings the copy level.
 */
function syncPilotWorkRecords(
	env: unknown,
	changes: CoreChange[],
	waitUntil: (promise: Promise<unknown>) => void,
) {
	const { WORKSPACE_RUNTIME: runtime } = env as WorkRecordPilotEnv;
	if (!runtime) return;
	const workItems = new Map(
		changes.flatMap((change) =>
			"workItemId" in change &&
			usesOrganizationStore(env as object, change.orgId)
				? [[change.workItemId, change.orgId] as const]
				: [],
		),
	);
	for (const [workItemId, orgId] of workItems)
		waitUntil(syncWorkRecord(runtime, orgId, workItemId));
}

/** Announce settled writes; a failed announcement only delays a waiter. */
export function announceCoreChanges(
	env: unknown,
	changes: CoreChange[],
	waitUntil: (promise: Promise<unknown>) => void,
): void {
	syncPilotWorkRecords(env, changes, waitUntil);
	const workOrganizations = new Set(
		changes.flatMap((change) => ("orgId" in change ? [change.orgId] : [])),
	);
	for (const change of [
		...changes,
		...[...workOrganizations].map((supervisorOrgId): CoreChange => ({
			supervisorOrgId,
		})),
	]) {
		const stub = signalStub(env, change);
		if (!stub) return;
		const topic = "supervisorOrgId" in change ? change.topic : undefined;
		waitUntil(stub.announceWorkChange(topic).catch(() => undefined));
	}
}

export type WorkChangeWake = "changed" | "closed" | "timeout";

/** The waiter's end of a hibernated socket to the signal object. */
export class WorkChangeSubscription {
	#announced = false;
	#topics = new Set<string>();
	#closed = false;
	#wake?: () => void;
	readonly #socket: WebSocket;

	constructor(socket: WebSocket) {
		this.#socket = socket;
		socket.addEventListener("message", (event) => {
			const data: unknown = (event as MessageEvent).data;
			this.#topics.add(
				typeof data === "string" && data ? data : WORK_CHANGE_MESSAGE,
			);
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

	/** What the announcements since the previous call named. */
	takeTopics(): string[] {
		const topics = [...this.#topics];
		this.#topics.clear();
		return topics;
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
export async function subscribeToChangeSignal(
	env: unknown,
	change: CoreChange,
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
