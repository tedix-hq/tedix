import { newWebSocketRpcSession } from "capnweb";
import { describe, expect, it, vi } from "vite-plus/test";
import type { CapnSessionStub } from "./contract";
import { mountCapnChat } from "./mount";
import { MAX_MESSAGE_BYTES } from "./session-root";

const CONVERSATION_ID = "home:main";
const HOST_TENANT = "T-host-org";
const ORIGIN = "https://tedix.os.tedix.dev";

async function openSocket(fetch: (request: Request) => Promise<Response>) {
	const request = new Request(`${ORIGIN}/capn`, {
		headers: { Upgrade: "websocket", Origin: ORIGIN, Cookie: "DS=abc" },
	});
	const response = await mountCapnChat(
		request,
		{ API_SERVICE: { fetch } },
		HOST_TENANT,
	);
	const socket = (response as Response & { webSocket?: WorkerdSocket | null })
		.webSocket;
	if (!socket) throw new Error("mountCapnChat returned no WebSocket");
	socket.accept();
	return socket;
}

async function openRealSession() {
	const socket = await openSocket(async (request) => {
		const path = new URL(request.url).pathname.replace(/^\/rpc\//, "");
		if (path === "kernelRuntime/listConversations")
			return Response.json({ json: { conversations: [] } });
		if (path === "kernelRuntime/readRunSet") {
			const scope = {
				organizationId: "org-1",
				conversationId: CONVERSATION_ID,
			};
			const json = {
				runSet: {
					...scope,
					activeRunIds: ["run-1"],
					runs: [
						{
							...scope,
							id: "run-1",
							status: "running",
							createdAt: "2026-08-16T00:00:00.000Z",
						},
					],
				},
			};
			return Response.json({ json });
		}
		if (path === "kernelRuntime/enqueueMessage") {
			throw new TypeError("upstream detail", {
				cause: new Error("binding failure"),
			});
		}
		return new Promise<never>(() => {});
	});
	const root = newWebSocketRpcSession<CapnSessionStub>(socket);
	return { root, socket };
}

/** workerd's server-side WebSocket: a DOM WebSocket plus `accept()`. */
type WorkerdSocket = WebSocket & { accept(): void };

describe("/capn client↔Worker roundtrip over a real WebSocket", () => {
	it("keeps the socket through overloaded authority checks and closes only on revocation", async () => {
		let status = 200;
		let unavailableReads = 0;
		const socket = await openSocket(async () => {
			if (status === 503) unavailableReads += 1;
			return status === 200
				? Response.json({ json: { conversations: [] } })
				: new Response(null, { status });
		});
		const closed = new Promise<CloseEvent>((resolve) =>
			socket.addEventListener("close", resolve, { once: true }),
		);
		try {
			status = 503;
			await vi.waitFor(
				() => expect(unavailableReads).toBeGreaterThanOrEqual(2),
				{ timeout: 12_000 },
			);
			expect(socket.readyState).toBe(WebSocket.OPEN);
			status = 403;
			expect((await closed).code).toBe(4003);
		} finally {
			socket.close();
		}
	}, 15_000);

	it("closes an idle socket after its session expires", async () => {
		let suspended = false;
		const socket = await openSocket(async (request) => {
			expect(request.headers.get("Cookie")).toBe("DS=abc");
			expect(request.headers.get("X-Tedix-Tenant-Id")).toBe(HOST_TENANT);
			return suspended
				? new Response(null, { status: 401 })
				: Response.json({ json: { conversations: [] } });
		});
		const closed = new Promise<CloseEvent>((resolve) =>
			socket.addEventListener("close", resolve, { once: true }),
		);
		try {
			suspended = true;
			expect((await closed).code).toBe(4003);
		} finally {
			socket.close();
		}
	});

	it("surfaces contract refusals verbatim and redacts everything else", async () => {
		const { root, socket } = await openRealSession();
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
			expect(log).toHaveBeenCalledWith(
				expect.objectContaining({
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
				}),
			);
		} finally {
			log.mockRestore();
			socket.close();
		}
	});

	it("logs a client that disposes its session as a peer close, not an error", async () => {
		const { root } = await openRealSession();
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const info = vi.spyOn(console, "info").mockImplementation(() => {});
		try {
			const conversation = await root.openConversation(CONVERSATION_ID);
			// A replay still in flight when the browser drops the session.
			void conversation.snapshot(null).catch(() => {});
			root[Symbol.dispose]();
			await vi.waitFor(
				() => {
					expect(info).toHaveBeenCalledWith(
						expect.objectContaining({ stage: "peer_closed", closeCode: 3000 }),
					);
				},
				{ timeout: 4_000 },
			);
			expect(error).not.toHaveBeenCalled();
		} finally {
			error.mockRestore();
			info.mockRestore();
		}
	});
});
