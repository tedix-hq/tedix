/**
 * Holds one machine's open connection: one object per organization and
 * machine name. A call queued for the machine is pushed over the socket and
 * its answer comes back on it. Claiming and storing go through the same round
 * a polling machine uses, so nothing about a call differs by path.
 *
 * The socket is accepted for hibernation and pings are answered without
 * waking the object, so a connection with no calls costs nothing.
 *
 * The same class also carries Work change signals, under object names of
 * their own (see `work-change-signal.ts`), so `workItems.wait` can sleep on a
 * hibernated socket instead of polling the database. Reusing this binding
 * also lets external-agent exchange counters use isolated object names.
 *
 * This file is loaded at Worker startup: it imports the database and the
 * round only when a call or an answer arrives.
 */

import type { ConversationWorkLink } from "@tedix/api-contract/schemas/workspace-work-chat";
import { DurableObject } from "cloudflare:workers";
import {
	acquireMachineConnectionLease,
	holdsMachineConnectionLease,
} from "./machine-connection-lease";
import {
	decodeMachineConnectionIdentity,
	MACHINE_CONNECTION_IDENTITY_HEADER,
	type MachineConnectionIdentity,
	type MachineToolCallOutcome,
	sendIfOpen,
	SHARED_BROWSER_CONNECTION_IDENTITY_HEADER,
} from "./machine-connection-protocol";
import {
	RECENT_CHANGES_HEADER,
	RECENT_CHANGES_KEY,
	recentChanges,
	type RecentChangesRecord,
	recordChange,
	WORK_CHANGE_MESSAGE,
	WORK_CHANGE_SUBSCRIBE_HEADER,
	WORK_CHANGE_TAG,
} from "./work-change-protocol";
import { requireWorkspaceRuntime } from "./workspace-runtime";

/** The machine pings every 30 s; silence makes it unavailable for pushes. */
const SILENT_MS = 100_000;

type Attachment = MachineConnectionIdentity & {
	openedAt: number;
	pullsCalls?: true;
	sharedTabs?: string[];
	/** The lease this socket was opened under. */
	epoch: number;
};
/** An answer already stored for a reporter, kept so a resend is acknowledged, not stored twice. */
type AnswerReceipt = {
	callId: string;
	reporterId: string;
	digest: string;
	at: number;
};

const RECEIPTS_KEY = "answer-receipts";
const RECEIPT_TTL_MS = 3_600_000;
const RECEIPT_MAX = 200;

export class MachineConnectionDO extends DurableObject<CloudflareEnv> {
	readonly #state: DurableObjectState;
	readonly #bindings: CloudflareEnv;

	constructor(state: DurableObjectState, env: CloudflareEnv) {
		super(state, env);
		this.#state = state;
		this.#bindings = env;
	}

	/** The upgrade, already checked by the connect route, which names the machine. */
	override async fetch(request: Request): Promise<Response> {
		if (request.headers.has(WORK_CHANGE_SUBSCRIBE_HEADER))
			return this.#subscribeToWorkChanges(request);
		const shared = request.headers.get(
			SHARED_BROWSER_CONNECTION_IDENTITY_HEADER,
		);
		const stamped =
			shared ?? request.headers.get(MACHINE_CONNECTION_IDENTITY_HEADER);
		if (
			request.headers.get("Upgrade")?.toLowerCase() !== "websocket" ||
			!stamped
		)
			return new Response("Expected a WebSocket upgrade", { status: 426 });
		const identity = decodeMachineConnectionIdentity(stamped);
		if (Boolean(shared) !== Boolean(identity.sharedBrowser))
			return new Response("Invalid machine connection scope", { status: 403 });
		// One connection per machine: a new one replaces the old, and the lease
		// moves to it before anything else runs, so two competing upgrades
		// leave exactly one current epoch.
		const epoch = await acquireMachineConnectionLease(
			this.#state.storage.kv,
			this.#bindings,
			identity,
		);
		if (epoch === null)
			return new Response("Replaced by a newer connection", { status: 409 });
		for (const old of this.#state.getWebSockets())
			old.close(4001, "Replaced by a newer connection");
		const { 0: client, 1: server } = new WebSocketPair();
		this.#state.acceptWebSocket(server);
		server.serializeAttachment({
			...identity,
			openedAt: Date.now(),
			epoch,
		} satisfies Attachment);
		this.#state.setWebSocketAutoResponse(
			new WebSocketRequestResponsePair("ping", "pong"),
		);
		// Calls that waited while the machine was away go out at once.
		if (!identity.sharedBrowser)
			this.#state.waitUntil(
				this.#round(server, { ...identity, openedAt: Date.now(), epoch }).catch(
					() => {},
				),
			);
		return new Response(null, { status: 101, webSocket: client });
	}

	/**
	 * A waiter's subscription to one Work Item's changes. The socket is
	 * accepted for hibernation, so an idle wait costs the object nothing; the
	 * waiter's read happens only after this answers, so no announcement that
	 * follows the read can be missed.
	 */
	#subscribeToWorkChanges(request: Request): Response {
		if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
			return new Response("Expected a WebSocket upgrade", { status: 426 });
		const { 0: client, 1: server } = new WebSocketPair();
		this.#state.acceptWebSocket(server, [WORK_CHANGE_TAG]);
		if (!request.headers.has(RECENT_CHANGES_HEADER))
			return new Response(null, { status: 101, webSocket: client });
		const now = Date.now();
		const { kv } = this.#state.storage;
		let record = kv.get<RecentChangesRecord>(RECENT_CHANGES_KEY);
		if (!record) {
			record = { since: now, at: {} };
			kv.put(RECENT_CHANGES_KEY, record);
		}
		return new Response(null, {
			status: 101,
			webSocket: client,
			headers: {
				[RECENT_CHANGES_HEADER]: JSON.stringify(recentChanges(record, now)),
			},
		});
	}

	/** True when the socket belongs to the current lease. */
	#holdsLease(identity: Attachment): boolean {
		return holdsMachineConnectionLease(this.#state.storage.kv, identity.epoch);
	}

	#receipts(now: number): AnswerReceipt[] {
		return (
			this.#state.storage.kv.get<AnswerReceipt[]>(RECEIPTS_KEY) ?? []
		).filter((receipt) => now - receipt.at < RECEIPT_TTL_MS);
	}

	#recordReceipt(callId: string, reporterId: string, digest: string): void {
		const now = Date.now();
		const kept = this.#receipts(now).filter(
			(receipt) =>
				!(receipt.callId === callId && receipt.reporterId === reporterId),
		);
		kept.push({ callId, reporterId, digest, at: now });
		this.#state.storage.kv.put(RECEIPTS_KEY, kept.slice(-RECEIPT_MAX));
	}

	/**
	 * A write this object stands for committed: wake every waiter. `remember`
	 * keeps when it happened, for a subscriber that read just before it joined.
	 */
	async announceWorkChange(topic?: string, remember = false): Promise<void> {
		if (remember) {
			const { kv } = this.#state.storage;
			const record = recordChange(
				kv.get<RecentChangesRecord>(RECENT_CHANGES_KEY),
				topic ?? WORK_CHANGE_MESSAGE,
				Date.now(),
			);
			if (record) kv.put(RECENT_CHANGES_KEY, record);
		}
		for (const socket of this.#state.getWebSockets(WORK_CHANGE_TAG)) {
			sendIfOpen(socket, topic ?? WORK_CHANGE_MESSAGE);
		}
		if (this.#state.storage.kv.get("work-chat-subscribers"))
			await this.#state.storage.setAlarm(Date.now());
	}

	async subscribeConversationToWork(link: ConversationWorkLink): Promise<void> {
		const storage = this.#state.storage;
		await storage.transaction(async (txn) => {
			const key = "work-chat-subscribers";
			const subscribers =
				(await txn.get<Record<string, ConversationWorkLink>>(key)) ?? {};
			const conversation = `${link.workspaceId}:${link.conversationId}`;
			const id = link.commentWatch
				? `${conversation}:comment:${link.commentWatch.id}`
				: conversation;
			subscribers[id] = link;
			await txn.put(key, subscribers);
			// Catch changes committed between capturing the cursor and subscribing.
			await txn.setAlarm(Date.now());
		});
	}

	override async alarm(): Promise<void> {
		const storage = this.#state.storage;
		const key = "work-chat-subscribers";
		const subscribers =
			storage.kv.get<Record<string, ConversationWorkLink>>(key);
		if (!subscribers) return;
		const runtime = requireWorkspaceRuntime(this.#bindings);
		for (const [id, link] of Object.entries(subscribers)) {
			const outcome = await runtime.deliverConversationWorkChanges(link);
			if (outcome === "more") await storage.setAlarm(Date.now());
			if (outcome !== "gone") continue;
			await storage.transaction(async (txn) => {
				const current =
					await txn.get<Record<string, ConversationWorkLink>>(key);
				if (!current) return;
				delete current[id];
				if (Object.keys(current).length) await txn.put(key, current);
				else await txn.delete(key);
			});
		}
		// A watch has one deadline even when the Work Item is quiet. An
		// announcement arriving during delivery may already have set an earlier alarm.
		if (!Object.values(subscribers).some((link) => link.commentWatch)) return;
		await storage.transaction(async (txn) => {
			const current = await txn.get<Record<string, ConversationWorkLink>>(key);
			let expiry = Infinity;
			for (const link of Object.values(current ?? {})) {
				if (link.commentWatch)
					expiry = Math.min(expiry, Date.parse(link.commentWatch.expiresAt));
			}
			if (!Number.isFinite(expiry)) return;
			const alarm = await txn.getAlarm();
			if (alarm === null || expiry < alarm) await txn.setAlarm(expiry);
		});
	}

	async consumeExternalAgentExchange(
		organizationId: string,
		principalId: string,
		windowStart: number,
	): Promise<boolean> {
		const storage = this.#state.storage.kv;
		const key = "external-agent-exchange";
		const spend = (budget: { windowStart: number; remaining: number }) => {
			if (budget.windowStart !== windowStart || budget.remaining <= 0)
				return false;
			storage.put(key, { windowStart, remaining: budget.remaining - 1 });
			return true;
		};
		const current = storage.get<{ windowStart: number; remaining: number }>(
			key,
		);
		if (current && current.windowStart >= windowStart) return spend(current);

		return this.#state.blockConcurrencyWhile(async () => {
			const [
				{ coreDb, withCoreStore },
				{ reserveExternalAgentExchangeBudget },
			] = await Promise.all([
				import("@tedix/db/core-store/scope"),
				import("@tedix/db/queries/external-agent-identity/sessions"),
			]);
			const remaining = await withCoreStore(this.#bindings, () =>
				reserveExternalAgentExchangeBudget(coreDb(this.#bindings), {
					organizationId,
					principalId,
					windowStart,
				}),
			);
			// A crash after the reservation fails closed for the rest of the minute.
			if (remaining === 0) {
				storage.put(key, { windowStart, remaining });
				return false;
			}
			return spend({ windowStart, remaining });
		});
	}

	#open(): { socket: WebSocket; identity: Attachment } | null {
		for (const socket of this.#state.getWebSockets()) {
			const identity = socket.deserializeAttachment() as Attachment | null;
			if (!identity || !this.#holdsLease(identity)) continue;
			const heardAt =
				this.#state.getWebSocketAutoResponseTimestamp(socket)?.getTime() ??
				identity.openedAt;
			if (Date.now() - heardAt <= SILENT_MS) return { socket, identity };
			// A sleeping machine is unavailable for pushes, but its next ping
			// can resume this socket. The client detects an unresponsive peer.
		}
		return null;
	}

	/**
	 * One round for a socket. It names the socket's lease epoch: the organization
	 * store refuses a superseded epoch in the same step as the claim, and the
	 * lease is checked again when the round returns. Returns the ids of
	 * answers that really were stored.
	 */
	async #round(
		socket: WebSocket,
		identity: Attachment,
		results?: MachineToolCallOutcome[],
	): Promise<string[]> {
		const [
			{ coreDb, withCoreStore },
			{ runMachineClaimRoundChecked },
			{ machineDeviceActive },
		] = await Promise.all([
			import("@tedix/db/core-store/scope"),
			import("./machine-claim-round"),
			import("./machine-devices"),
		]);
		const { deviceId } = identity;
		if (
			deviceId &&
			!(await withCoreStore(this.#bindings, () =>
				machineDeviceActive(
					{ db: coreDb(this.#bindings) },
					{ orgId: identity.orgId, deviceId },
				),
			))
		) {
			try {
				socket.close(4003, "This Mac's link was revoked");
			} catch {
				// Already closed.
			}
			return [];
		}
		const result = await withCoreStore(this.#bindings, async () => {
			const db = coreDb(this.#bindings);
			const { sharedBrowser } = identity;
			if (sharedBrowser) {
				const { getMachineWritesOff } =
					await import("@tedix/db/queries/runner-policy");
				if (await getMachineWritesOff(db, identity.orgId)) {
					socket.close(4003, "Machine writes were turned off");
					return null;
				}
			}
			const tabs = sharedBrowser
				? (socket.deserializeAttachment() as Attachment).sharedTabs
				: undefined;
			if (sharedBrowser && !tabs) return null;
			return runMachineClaimRoundChecked(
				db,
				{
					orgId: identity.orgId,
					machineName: identity.machineName,
					reporterId: identity.reporterId,
					reporterAccount: identity.reporterAccount,
					deviceId,
					...(sharedBrowser && tabs
						? { share: { ...sharedBrowser, tabs } }
						: {}),
					limit: 10,
					results,
				},
				{
					bindings: this.#bindings,
					epoch: identity.epoch,
					stillCurrent: () => this.#holdsLease(identity),
				},
			);
		});
		if (!result) return [];
		if (result.fenced) {
			try {
				socket.close(4001, "Replaced by a newer connection");
			} catch {
				// Already closed.
			}
			return result.answeredCallIds;
		}
		const tabs = identity.sharedBrowser
			? (socket.deserializeAttachment() as Attachment).sharedTabs
			: undefined;
		for (const call of result.calls) {
			// The tab may have been unshared while the claim was in flight.
			if (
				identity.sharedBrowser &&
				call.input.action !== "list" &&
				(typeof call.input.tab !== "string" || !tabs?.includes(call.input.tab))
			)
				continue;
			if (!sendIfOpen(socket, JSON.stringify(call))) break;
		}
		return result.answeredCallIds;
	}

	/** Close the machine's connections: its device link was revoked. */
	async disconnect(): Promise<void> {
		for (const socket of this.#state.getWebSockets()) {
			if (this.#state.getTags(socket).includes(WORK_CHANGE_TAG)) continue;
			try {
				socket.close(4003, "This Mac's link was revoked");
			} catch {
				// Already closed.
			}
		}
	}

	/** True while the machine holds a connection that still pings. */
	async connected(): Promise<boolean> {
		return this.#open() !== null;
	}

	async deviceReconnectedAfter(
		deviceId: string,
		after: number,
	): Promise<boolean> {
		const open = this.#open();
		return (
			open?.identity.deviceId === deviceId && open.identity.openedAt > after
		);
	}

	/** Wake the machine without claiming calls for a socket that may be asleep. */
	async push(): Promise<boolean> {
		const open = this.#open();
		if (!open) return false;
		if (open.identity.sharedBrowser)
			return this.#pushSharedBrowser(open.socket, open.identity);
		if (open.identity.pullsCalls) {
			const { MACHINE_CALLS_PENDING_MESSAGE } =
				await import("@tedix/api-contract/schemas/machine-constants");
			sendIfOpen(open.socket, MACHINE_CALLS_PENDING_MESSAGE);
		} else {
			await this.#round(open.socket, open.identity);
		}
		return true;
	}

	async #pushSharedBrowser(socket: WebSocket, identity: Attachment) {
		if (!identity.sharedTabs) return false;
		try {
			await this.#round(socket, identity);
			return true;
		} catch {
			// There is no polling to pick up a missed push. Reconnect and send
			// the current tab list again to recover any still-queued calls.
			try {
				socket.close(1011, "Shared browser delivery failed");
			} catch {
				// Already closed.
			}
			return false;
		}
	}

	/** An answer from the machine: `{ callId, ok, result | error }`. */
	override async webSocketMessage(
		socket: WebSocket,
		message: string | ArrayBuffer,
	): Promise<void> {
		const identity = socket.deserializeAttachment() as Attachment | null;
		if (!identity || typeof message !== "string") return;
		if (!this.#holdsLease(identity)) {
			// A connection that lost the lease must not claim or store anything.
			try {
				socket.close(4001, "Replaced by a newer connection");
			} catch {
				// Already closed.
			}
			return;
		}
		const { MACHINE_CLAIM_CALLS_MESSAGE } =
			await import("@tedix/api-contract/schemas/machine-constants");
		if (!identity.sharedBrowser && message === MACHINE_CLAIM_CALLS_MESSAGE) {
			if (!identity.pullsCalls)
				socket.serializeAttachment({ ...identity, pullsCalls: true });
			await this.#round(socket, identity);
			return;
		}
		let value: unknown;
		try {
			value = JSON.parse(message);
		} catch {
			return;
		}
		const { MachineToolCallOutcomeSchema, SharedBrowserTabsSchema } =
			await import("@tedix/api-contract/schemas/machine-tool-calls");
		if (identity.sharedBrowser) {
			const update = SharedBrowserTabsSchema.safeParse(value);
			if (update.success) {
				if (!this.#holdsLease(identity)) return;
				const updated = { ...identity, sharedTabs: update.data.tabs };
				socket.serializeAttachment(updated);
				await this.#pushSharedBrowser(socket, updated);
				return;
			}
			if (!identity.sharedTabs) return;
		}
		const outcome = MachineToolCallOutcomeSchema.safeParse(value).data;
		if (!outcome) return;
		if (outcome.partial) {
			await this.#round(socket, identity, [outcome]);
			return;
		}
		// The same reporter resending an answer already stored gets the same
		// acknowledgement and changes nothing; a different reporter does not.
		const { hashValue } = await import("@tedix/agent-governance/hash");
		const digest = await hashValue(outcome);
		if (!this.#holdsLease(identity)) return;
		const sent = this.#receipts(Date.now()).some(
			(receipt) =>
				receipt.callId === outcome.callId &&
				receipt.reporterId === identity.reporterId &&
				receipt.digest === digest,
		);
		if (sent) {
			sendIfOpen(socket, JSON.stringify({ answered: outcome.callId }));
			return;
		}
		try {
			const answered = await this.#round(socket, identity, [outcome]);
			// Only an answer the store accepted is acknowledged: one refused
			// because this reporter no longer owns the claim stays unanswered,
			// so the machine does not drop it.
			if (!answered.includes(outcome.callId)) return;
			this.#recordReceipt(outcome.callId, identity.reporterId, digest);
			// Until it hears this, the machine keeps the answer to send again.
			if (this.#holdsLease(identity))
				sendIfOpen(socket, JSON.stringify({ answered: outcome.callId }));
		} catch (error) {
			console.warn("[machine-connection] storing an answer failed", {
				name: error instanceof Error ? error.name : "unknown",
			});
		}
	}

	override async webSocketClose(
		socket: WebSocket,
		code: number,
	): Promise<void> {
		try {
			socket.close(code === 1005 || code === 1006 ? 1000 : code);
		} catch {
			// Already closed.
		}
	}
}
