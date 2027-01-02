import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { ConversationWorkLink } from "@tedix/api-contract/schemas/workspace-work-chat";
import type { runMachineClaimRoundChecked } from "./machine-claim-round";
import { MachineConnectionDO } from "./machine-connection-do";
import {
	MACHINE_CONNECTION_IDENTITY_HEADER,
	type MachineConnectionIdentity,
	SHARED_BROWSER_CONNECTION_IDENTITY_HEADER,
} from "./machine-connection-protocol";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

const { round, acquireLease, reserve } = vi.hoisted(() => ({
	round: vi.fn<typeof runMachineClaimRoundChecked>(async () => ({
		fenced: false,
		calls: [],
		answeredCallIds: [],
	})),
	acquireLease: vi.fn(async (_lease: { epoch: number }) => ({ current: true })),
	reserve: vi.fn(async () => 2),
}));
vi.mock("./machine-claim-round", () => ({
	runMachineClaimRoundChecked: round,
}));
vi.mock("./organization-machine", () => ({
	organizationMachineRuntime: () => ({
		organizationMachineLeaseAcquire: acquireLease,
	}),
}));
vi.mock("@tedix/db/queries/external-agent-identity/sessions", () => ({
	reserveExternalAgentExchangeBudget: reserve,
}));
vi.mock("@tedix/db/core-store/scope", () => ({
	coreDb: () => ({}),
	withCoreStore: (_env: unknown, run: () => Promise<unknown>) => run(),
}));
vi.mock("@tedix/db/queries/runner-policy", () => ({
	getMachineWritesOff: async () => false,
}));

it("relays a comment watch separately from linked Work and cleans it up at its one deadline", async () => {
	const values = new Map<string, unknown>();
	let next: number | null = null;
	const txn = {
		get: async (key: string) => structuredClone(values.get(key)),
		put: async (key: string, value: unknown) => {
			values.set(key, value);
		},
		delete: async (key: string) => values.delete(key),
		getAlarm: async () => next,
		setAlarm: async (at: number) => {
			next = at;
		},
	};
	const state = {
		storage: {
			kv: { get: (key: string) => structuredClone(values.get(key)) },
			transaction: (run: (storage: typeof txn) => Promise<unknown>) => run(txn),
		},
	} as unknown as DurableObjectState;
	const link = {
		organizationId: "org",
		workspaceId: "ws",
		conversationId: "chat",
		workItemId: "work",
	};
	const expiry = Date.now() + 3_600_000;
	const watch = {
		...link,
		commentWatch: { id: "watch", expiresAt: new Date(expiry).toISOString() },
	};
	const deliverConversationWorkChanges = vi.fn(
		async (link: ConversationWorkLink) =>
			link.commentWatch && closed ? "gone" : "linked",
	);
	let closed = false;
	const relay = new MachineConnectionDO(state, {
		WORKSPACE_RUNTIME: { deliverConversationWorkChanges },
	} as unknown as CloudflareEnv);
	await relay.subscribeConversationToWork(link);
	await relay.subscribeConversationToWork(watch);
	next = null;
	await relay.alarm();
	expect(deliverConversationWorkChanges.mock.calls).toEqual([[link], [watch]]);
	expect(next).toBe(expiry);

	closed = true;
	next = null;
	await relay.alarm();
	expect(next).toBeNull();
	deliverConversationWorkChanges.mockClear();
	await relay.alarm();
	expect(deliverConversationWorkChanges.mock.calls).toEqual([[link]]);
});

describe("external-agent exchange counter", () => {
	it("keeps the remaining exchange budget across object restarts and rejects old windows", async () => {
		const values = new Map<string, unknown>();
		const state = {
			storage: {
				kv: { get: values.get.bind(values), put: values.set.bind(values) },
			},
			blockConcurrencyWhile: (run: () => Promise<unknown>) => run(),
		} as unknown as DurableObjectState;
		const open = () => new MachineConnectionDO(state, {} as CloudflareEnv);
		await open().consumeExternalAgentExchange("org", "agent", 100);
		const restarted = open();
		const spend = (window: number) =>
			restarted.consumeExternalAgentExchange("org", "agent", window);
		expect(await spend(100)).toBe(true);
		expect(await spend(100)).toBe(false);
		expect(reserve).toHaveBeenCalledTimes(1);
		expect(await spend(101)).toBe(true);
		expect(await spend(100)).toBe(false);
	});
});

describe("machine connection lease and answer receipts", () => {
	afterEach(() => {
		round.mockClear();
		acquireLease.mockClear();
		vi.unstubAllGlobals();
	});

	function harness() {
		const values = new Map<string, unknown>();
		const sockets: FakeSocket[] = [];
		const pending: Promise<unknown>[] = [];
		class FakeSocket {
			attachment: unknown = null;
			sent: string[] = [];
			closed: number | null = null;
			send(message: string) {
				if (this.closed !== null)
					throw new TypeError("Can't call WebSocket send() after close().");
				this.sent.push(message);
			}
			close(code: number) {
				this.closed = code;
			}
			serializeAttachment(value: unknown) {
				this.attachment = value;
			}
			deserializeAttachment() {
				return this.attachment;
			}
		}
		vi.stubGlobal(
			"WebSocketPair",
			class {
				0 = new FakeSocket();
				1 = new FakeSocket();
			},
		);
		vi.stubGlobal("Response", class {});
		vi.stubGlobal("WebSocketRequestResponsePair", class {});
		const state = {
			storage: {
				kv: { get: values.get.bind(values), put: values.set.bind(values) },
			},
			getWebSockets: () => sockets,
			acceptWebSocket: (socket: FakeSocket) => sockets.push(socket),
			setWebSocketAutoResponse: () => {},
			getWebSocketAutoResponseTimestamp: () => null,
			waitUntil: (run: Promise<unknown>) => pending.push(run),
		} as unknown as DurableObjectState;
		const connection = new MachineConnectionDO(state, {} as CloudflareEnv);
		const connect = async (
			overrides: Partial<MachineConnectionIdentity> = {},
		) => {
			const before = sockets.length;
			const header = overrides.sharedBrowser
				? SHARED_BROWSER_CONNECTION_IDENTITY_HEADER
				: MACHINE_CONNECTION_IDENTITY_HEADER;
			const request = new Request("https://x/", {
				headers: {
					Upgrade: "websocket",
					[header]: encodeURIComponent(
						JSON.stringify({
							orgId: "org",
							machineName: "mac",
							reporterId: "reporter-a",
							...overrides,
						}),
					),
				},
			});
			await connection.fetch(request);
			await Promise.all(pending.splice(0));
			round.mockClear();
			const socket = sockets[before];
			if (!socket) throw new Error("Machine connection was not accepted");
			return socket as unknown as WebSocket & FakeSocket;
		};
		return { connection, connect };
	}

	const callId = "6f1c1f0e-2f6a-4f0e-9f3e-1a2b3c4d5e6f";
	const answer = JSON.stringify({ callId, ok: true, result: "x" });
	const receipt = JSON.stringify({ answered: callId });

	it("pushes calls and stores answers under the socket's current browser share", async () => {
		const { connection, connect } = harness();
		const share = { chat: "a".repeat(64), tedi: "tedi-a" };
		const socket = await connect({
			reporterAccount: "user:owner",
			sharedBrowser: share,
		});
		await connection.push();
		await connection.webSocketMessage(socket, answer);
		expect(round).not.toHaveBeenCalled();

		const tab = crypto.randomUUID();
		await connection.webSocketMessage(socket, JSON.stringify({ tabs: [tab] }));
		const roundInput = expect.objectContaining({
			reporterAccount: "user:owner",
			share: { ...share, tabs: [tab] },
		});
		expect(round.mock.lastCall?.[1]).toEqual(roundInput);
		const call = {
			callId,
			tool: "browser_tab" as const,
			input: { action: "snapshot", tab },
		};
		round.mockResolvedValueOnce({
			fenced: false,
			calls: [call],
			answeredCallIds: [],
		});
		await connection.push();
		expect(round.mock.lastCall?.[1]).toEqual(roundInput);
		expect(socket.sent).toEqual([JSON.stringify(call)]);

		const next = crypto.randomUUID();
		await connection.webSocketMessage(socket, JSON.stringify({ tabs: [next] }));
		await connection.webSocketMessage(socket, answer);
		expect(round.mock.lastCall?.[1]).toMatchObject({
			share: { ...share, tabs: [next] },
			results: [JSON.parse(answer)],
		});
		expect(round.mock.lastCall?.[2]?.epoch).toBe(
			acquireLease.mock.lastCall![0].epoch,
		);
		expect(socket.sent).toEqual([JSON.stringify(call)]);
	});

	it("does not submit an answer from a replaced connection", async () => {
		const { connection, connect } = harness();
		const first = await connect();
		await connect();
		await connection.webSocketMessage(first, answer);
		expect(round).not.toHaveBeenCalled();
	});

	it("does not acknowledge an answer the store did not accept, so the machine keeps it", async () => {
		const { connection, connect } = harness();
		const socket = await connect();
		await connection.webSocketMessage(socket, answer);
		expect(socket.sent).toEqual([]);
		round.mockResolvedValueOnce({
			fenced: false,
			calls: [],
			answeredCallIds: [callId],
		});
		await connection.webSocketMessage(socket, answer);
		expect(round).toHaveBeenCalledTimes(2);
		expect(socket.sent).toEqual([receipt]);
	});

	it("acknowledges a resend after the socket closed mid-round without submitting it again", async () => {
		const { connection, connect } = harness();
		const socket = await connect();
		round.mockImplementationOnce(async () => {
			socket.close(1000);
			return { fenced: false, calls: [], answeredCallIds: [callId] };
		});
		await connection.webSocketMessage(socket, answer);
		expect(round).toHaveBeenCalledTimes(1);
		const reconnected = await connect();
		await connection.webSocketMessage(reconnected, answer);
		expect(round).not.toHaveBeenCalled();
		expect(reconnected.sent).toEqual([receipt]);
	});

	it("closes a socket when its registered lease is fenced by the store", async () => {
		const { connection, connect } = harness();
		await connect();
		const socket = await connect();
		round.mockResolvedValueOnce({
			fenced: true,
			answeredCallIds: [],
		});
		await connection.webSocketMessage(socket, answer);
		expect(round.mock.lastCall?.[2]?.epoch).toBe(
			acquireLease.mock.lastCall![0].epoch,
		);
		expect(socket.closed).toBe(4001);
	});
});
