import { describe, expect, it, vi } from "vite-plus/test";
import { MachineConnectionDO } from "./machine-connection-do";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

const { round } = vi.hoisted(() => ({
	round: vi.fn(
		async (
			_db: unknown,
			params: { results?: { callId: string }[] },
			_options?: unknown,
		) => ({
			fenced: false as const,
			calls: [],
			// The shared store accepts every answer unless a test says otherwise.
			answeredCallIds: (params.results ?? []).map((result) => result.callId),
		}),
	),
}));
vi.mock("./machine-claim-round", () => ({
	runMachineClaimRoundChecked: round,
}));
vi.mock("./organization-machine", () => ({
	organizationMachinePilot: () => undefined,
}));
vi.mock("@tedix/db/queries/machines/polls", () => ({
	acquireSharedMachineLease: async () => true,
}));
const { reserve } = vi.hoisted(() => ({ reserve: vi.fn(async () => 30) }));
vi.mock("@tedix/db/queries/external-agent-identity/sessions", () => ({
	reserveExternalAgentExchangeBudget: reserve,
}));
vi.mock("@tedix/db/core-store/scope", () => ({
	coreDb: () => ({}),
	withCoreStore: (_env: unknown, run: () => Promise<unknown>) => run(),
}));

describe("external-agent exchange counter", () => {
	it("reserves once per minute and keeps the remaining budget across object restarts", async () => {
		const values = new Map<string, unknown>();
		const state = {
			storage: {
				kv: { get: values.get.bind(values), put: values.set.bind(values) },
			},
			blockConcurrencyWhile: (run: () => Promise<unknown>) => run(),
		} as unknown as DurableObjectState;
		const open = () => new MachineConnectionDO(state, {} as CloudflareEnv);
		const first = open();
		expect(await first.consumeExternalAgentExchange("org", "agent", 100)).toBe(
			true,
		);
		const restarted = open();
		const sameMinute = await Promise.all(
			Array.from({ length: 35 }, () =>
				restarted.consumeExternalAgentExchange("org", "agent", 100),
			),
		);
		expect(sameMinute.filter(Boolean)).toHaveLength(29);
		expect(reserve).toHaveBeenCalledTimes(1);
		expect(
			await restarted.consumeExternalAgentExchange("org", "agent", 101),
		).toBe(true);
		expect(
			await restarted.consumeExternalAgentExchange("org", "agent", 100),
		).toBe(false);
		expect(reserve).toHaveBeenCalledTimes(2);
	});
});

describe("machine connection lease and answer receipts", () => {
	function harness() {
		const values = new Map<string, unknown>();
		const sockets: FakeSocket[] = [];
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
		vi.stubGlobal(
			"Response",
			class {
				constructor(
					_body: unknown,
					readonly init: { status: number },
				) {}
				get status() {
					return this.init.status;
				}
			},
		);
		const state = {
			storage: {
				kv: { get: values.get.bind(values), put: values.set.bind(values) },
			},
			getWebSockets: () => sockets,
			acceptWebSocket: (socket: FakeSocket) => sockets.push(socket),
			setWebSocketAutoResponse: () => {},
			waitUntil: () => {},
		} as unknown as DurableObjectState;
		const connection = new MachineConnectionDO(state, {} as CloudflareEnv);
		const connect = async (reporterId: string) => {
			const before = sockets.length;
			const request = new Request("https://x/", {
				headers: {
					Upgrade: "websocket",
					"X-Tedix-Machine-Connection": encodeURIComponent(
						JSON.stringify({ orgId: "org", machineName: "mac", reporterId }),
					),
				},
			});
			await connection.fetch(request).catch(() => {});
			return sockets[before] as unknown as WebSocket & FakeSocket;
		};
		return { connection, connect, sockets };
	}

	const answer = JSON.stringify({
		callId: "6f1c1f0e-2f6a-4f0e-9f3e-1a2b3c4d5e6f",
		ok: true,
		result: "x",
	});

	it("lets only the newest connection answer and acknowledges a resend once", async () => {
		const { connection, connect } = harness();
		round.mockClear();
		const first = await connect("reporter-a");
		const second = await connect("reporter-a");
		await connection.webSocketMessage(first, answer);
		expect(first.closed).toBe(4001);
		const storing = () =>
			round.mock.calls.filter(
				(call) => (call[1] as { results?: unknown } | undefined)?.results,
			);
		expect(storing()).toHaveLength(0);

		await connection.webSocketMessage(second, answer);
		await connection.webSocketMessage(second, answer);
		expect(storing()).toHaveLength(1);
		expect(
			second.sent.filter((message) => message.includes("6f1c1f0e")),
		).toHaveLength(2);
	});

	it("does not acknowledge an answer the store did not accept, so the machine keeps it", async () => {
		const { connection, connect } = harness();
		round.mockClear();
		const socket = await connect("reporter-a");
		round.mockImplementationOnce(async () => ({
			fenced: false as const,
			calls: [],
			answeredCallIds: [],
		}));
		await connection.webSocketMessage(socket, answer);
		expect(socket.sent.some((message) => message.includes("answered"))).toBe(
			false,
		);
		// A resend is stored again, not dropped as already answered.
		await connection.webSocketMessage(socket, answer);
		expect(socket.sent.filter((m) => m.includes("answered"))).toHaveLength(1);
	});

	it("stores an answer whose socket closed mid-round without throwing", async () => {
		const { connection, connect } = harness();
		round.mockClear();
		const socket = await connect("reporter-a");
		round.mockImplementationOnce(async (_db, params) => {
			socket.close(1000);
			return {
				fenced: false as const,
				calls: [],
				answeredCallIds: (params.results ?? []).map((r) => r.callId),
			};
		});
		await expect(
			connection.webSocketMessage(socket, answer),
		).resolves.toBeUndefined();
		// The answer is stored, so a resend on the closed socket is not stored again.
		await expect(
			connection.webSocketMessage(socket, answer),
		).resolves.toBeUndefined();
		expect(round).toHaveBeenCalledTimes(1);
		expect(socket.sent).toHaveLength(0);
	});

	it("passes the socket's epoch to the round and sends nothing when the round is fenced", async () => {
		const { connection, connect } = harness();
		round.mockClear();
		const socket = await connect("reporter-a");
		round.mockImplementationOnce(async () => ({
			fenced: true as const,
			answeredCallIds: [],
		}));
		await connection.webSocketMessage(socket, answer);
		const options = round.mock.calls.at(-1)?.[2] as { epoch?: number };
		expect(options.epoch).toBe(1);
		expect(socket.closed).toBe(4001);
		expect(socket.sent).toHaveLength(0);
	});
});
