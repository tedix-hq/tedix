import { newWebSocketRpcSession } from "capnweb";
import { describe, expect, it, vi } from "vite-plus/test";
import type { CapnSessionStub } from "./contract";
import { mountCapnChat } from "./mount";
import { MAX_MESSAGE_BYTES } from "./session-root";

type RpcHandler = (path: string, input: unknown) => unknown | Promise<unknown>;

function apiService(handler: RpcHandler) {
	return {
		fetch: async (request: Request): Promise<Response> => {
			const path = new URL(request.url).pathname.replace(/^\/rpc\//, "");
			const body = (await request.json()) as { json?: unknown };
			const result = await handler(path, body.json);
			return result instanceof Response
				? result
				: Response.json({ json: result });
		},
	};
}

const CONVERSATION_ID = "home:main";
const HOST_TENANT = "T-host-org";
const ORIGIN = "https://tedix.os.tedix.dev";

function runSet(activeRunIds: string[], runIds: string[] = activeRunIds) {
	return {
		runSet: {
			organizationId: "org-1",
			conversationId: CONVERSATION_ID,
			activeRunIds,
			runs: runIds.map((id) => ({
				id,
				organizationId: "org-1",
				conversationId: CONVERSATION_ID,
				status: "running",
				createdAt: "2026-08-16T00:00:00.000Z",
			})),
		},
	};
}

const HEAD = () => new Promise<never>(() => {});

function upgradeRequest(): Request {
	return new Request(`${ORIGIN}/capn`, {
		headers: { Upgrade: "websocket", Origin: ORIGIN, Cookie: "DS=abc" },
	});
}

async function openRealSession(handler: RpcHandler) {
	const service = apiService((path, input) => {
		if (path === "kernelRuntime/listConversations")
			return { conversations: [] };
		return handler(path, input);
	});
	const response = await mountCapnChat(
		upgradeRequest(),
		{ API_SERVICE: service },
		HOST_TENANT,
	);
	expect(response.status).toBe(101);
	const socket = (response as Response & { webSocket?: WorkerdSocket | null })
		.webSocket;
	if (!socket) throw new Error("mountCapnChat returned no WebSocket");
	socket.accept();
	const root = newWebSocketRpcSession<CapnSessionStub>(socket);
	return { root, socket };
}

/** workerd's server-side WebSocket: a DOM WebSocket plus `accept()`. */
type WorkerdSocket = WebSocket & { accept(): void };

async function until(
	predicate: () => boolean,
	label: string,
	budgetMs = 15_000,
): Promise<void> {
	const deadline = Date.now() + budgetMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise<void>((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`timed out waiting for ${label}`);
}

describe("/capn client↔Worker roundtrip over a real WebSocket", () => {
	it("keeps the socket through overloaded authority checks and closes only on revocation", async () => {
		let status = 200;
		let unavailableReads = 0;
		const response = await mountCapnChat(
			upgradeRequest(),
			{
				API_SERVICE: {
					fetch: async () => {
						if (status === 503) unavailableReads += 1;
						return status === 200
							? Response.json({ json: { conversations: [] } })
							: new Response(null, { status });
					},
				},
			},
			HOST_TENANT,
		);
		const socket = (response as Response & { webSocket: WorkerdSocket })
			.webSocket;
		socket.accept();
		let closeEvent: CloseEvent | undefined;
		const closed = new Promise<CloseEvent>((resolve) =>
			socket.addEventListener(
				"close",
				(event) => {
					closeEvent = event;
					resolve(event);
				},
				{ once: true },
			),
		);
		try {
			status = 503;
			await until(() => unavailableReads >= 2, "overloaded authority checks");
			expect(closeEvent).toBeUndefined();
			status = 403;
			expect((await closed).code).toBe(4003);
		} finally {
			socket.close();
		}
	}, 15_000);

	it("closes an idle socket after its session expires", async () => {
		let suspended = false;
		const service = {
			fetch: async (request: Request) => {
				expect(request.headers.get("Cookie")).toBe("DS=abc");
				expect(request.headers.get("X-Tedix-Tenant-Id")).toBe(HOST_TENANT);
				return suspended
					? new Response(null, { status: 401 })
					: Response.json({ json: { conversations: [] } });
			},
		};
		const response = await mountCapnChat(
			upgradeRequest(),
			{ API_SERVICE: service },
			HOST_TENANT,
		);
		expect(response.status).toBe(101);
		const socket = (response as Response & { webSocket?: WorkerdSocket | null })
			.webSocket;
		if (!socket) throw new Error("missing client socket");
		socket.accept();
		const closed = new Promise<CloseEvent>((resolve) =>
			socket.addEventListener("close", resolve, { once: true }),
		);
		try {
			suspended = true;
			const event = await closed;
			expect(event.code).toBe(4003);
			expect(event.reason).toBe("Organization access changed; reconnect.");
		} finally {
			socket.close();
		}
	});

	it("surfaces contract refusals verbatim and redacts everything else", async () => {
		const { root, socket } = await openRealSession((path) => {
			if (path === "kernelRuntime/readRunSet") return runSet(["run-1"]);
			if (path === "kernelRuntime/enqueueMessage") {
				throw new TypeError("upstream detail", {
					cause: new Error("binding failure"),
				});
			}
			return HEAD();
		});
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const conversation = await root.openConversation(CONVERSATION_ID);

			await expect(
				conversation.enqueue(
					{ content: "x".repeat(MAX_MESSAGE_BYTES + 1) },
					"k",
				),
			).rejects.toThrow(/Message too large/);
			await expect(
				conversation.snapshot({ runId: "run-1", offset: -1 }),
			).rejects.toThrow(/Invalid cursor.offset/);
			await expect(root.readAttention(1e9)).rejects.toThrow(
				/^Invalid attention input/,
			);
			expect(log).not.toHaveBeenCalled();

			await expect(
				conversation.enqueue({ content: "hi" }, "k"),
			).rejects.toThrow(
				/^The connection was interrupted\. Please try again\.$/,
			);
			expect(log).toHaveBeenCalledWith({
				message: "capnweb session error",
				stage: "call",
				errorClass: "TypeError",
				exception: {
					type: "TypeError",
					message: "upstream detail",
					stack: expect.stringContaining("TypeError: upstream detail"),
					cause: {
						type: "Error",
						message: "binding failure",
						stack: expect.stringContaining("Error: binding failure"),
					},
				},
			});
		} finally {
			log.mockRestore();
			socket.close();
		}
	});

	it("logs a client that disposes its session as a peer close, not an error", async () => {
		const { root } = await openRealSession((path) => {
			if (path === "kernelRuntime/readRunSet") return runSet(["run-1"]);
			return HEAD();
		});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const info = vi.spyOn(console, "info").mockImplementation(() => {});
		try {
			const conversation = await root.openConversation(CONVERSATION_ID);
			// A replay still in flight when the browser drops the session.
			void conversation.snapshot(null).catch(() => {});
			root[Symbol.dispose]();
			await until(
				() =>
					info.mock.calls.some(
						([entry]) =>
							(entry as { message?: unknown })?.message ===
							"capnweb session closed by peer",
					),
				"peer close log",
				4_000,
			);
			expect(info).toHaveBeenCalledWith({
				message: "capnweb session closed by peer",
				stage: "peer_closed",
				errorClass: "Error",
				closeCode: 3000,
			});
			expect(error).not.toHaveBeenCalled();
		} finally {
			error.mockRestore();
			info.mockRestore();
		}
	});
});
