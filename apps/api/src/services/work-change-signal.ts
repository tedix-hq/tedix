/**
 * Push signals for Work Item and workspace waits. A waiter subscribes before
 * reading, then sleeps until the Durable Object relays a signal. Signals
 * carry no data. Names under MACHINE_CONNECTIONS are separate from machines
 * and the Work Item names retain their original organization scope.
 */
import type { ConversationWorkLink } from "@tedix/api-contract/schemas/workspace-work-chat";
import type {
	CoreChange,
	UnreadAudience,
} from "@tedix/db/core-store/work-change";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { MachineConnectionDO } from "./machine-connection-do";
import {
	RECENT_CHANGES_HEADER,
	type RecentChanges,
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
				: "unreadOrgId" in change
					? `supervisor-change:${change.unreadOrgId}`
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

const UNREAD_IN_WORKSPACE = "unread-in:";
const UNREAD_FOR_USER = "unread-for:";

/** Unread changes share the organization's signal and name whom they concern. */
function unreadSignal(audience: UnreadAudience): string {
	return "userId" in audience
		? `${UNREAD_FOR_USER}${audience.userId}`
		: `${UNREAD_IN_WORKSPACE}${audience.inWorkspaceId}`;
}

/** Separate what a signal says about unread counts from its public topics. */
export function splitUnreadSignals(signals: readonly string[]) {
	const topics: string[] = [];
	const workspaceIds: string[] = [];
	const userIds: string[] = [];
	for (const signal of signals) {
		if (signal.startsWith(UNREAD_IN_WORKSPACE))
			workspaceIds.push(signal.slice(UNREAD_IN_WORKSPACE.length));
		else if (signal.startsWith(UNREAD_FOR_USER))
			userIds.push(signal.slice(UNREAD_FOR_USER.length));
		else topics.push(signal);
	}
	return { topics, workspaceIds, userIds };
}

/** Announce settled writes; a failed announcement only delays a waiter. */
export function announceCoreChanges(
	env: unknown,
	changes: CoreChange[],
	waitUntil: (promise: Promise<unknown>) => void,
): void {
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
		const topic =
			"supervisorOrgId" in change
				? change.topic
				: "unreadOrgId" in change
					? unreadSignal(change)
					: undefined;
		const forOrganization =
			"supervisorOrgId" in change || "unreadOrgId" in change;
		waitUntil(
			stub.announceWorkChange(topic, forOrganization).catch(() => undefined),
		);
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
	/** What an organization's signal announced shortly before this subscription. */
	readonly recent?: RecentChanges;

	constructor(socket: WebSocket, recent?: RecentChanges) {
		this.#socket = socket;
		this.recent = recent;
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
			headers: {
				Upgrade: "websocket",
				[WORK_CHANGE_SUBSCRIBE_HEADER]: "1",
				...("supervisorOrgId" in change && { [RECENT_CHANGES_HEADER]: "1" }),
			},
		});
		const socket = response.webSocket;
		if (response.status !== 101 || !socket) return null;
		socket.accept();
		const recent =
			"supervisorOrgId" in change
				? response.headers.get(RECENT_CHANGES_HEADER)
				: null;
		return new WorkChangeSubscription(
			socket,
			recent ? (JSON.parse(recent) as RecentChanges) : undefined,
		);
	} catch {
		return null;
	}
}
