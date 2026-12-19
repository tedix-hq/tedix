import { describe, expect, it } from "vite-plus/test";
import type { EmbeddedCapabilityAdapter } from "@tedix/chat-transport/embedded-capability";
import { createEmbeddedClient } from "@tedix/chat-transport/embedded-client";
import { mountEmbeddedCapability } from "@tedix/chat-transport/embedded-mount";
import { authenticateEmbeddedSocket } from "@tedix/chat-transport/embedded-session-connector";

const ORIGIN = "https://staging.example-saas.com";
const STREAM_URL = "https://example-saas.tedi.tedix.dev";

function adapter(overrides: Partial<EmbeddedCapabilityAdapter> = {}) {
	const authority = {
		sessionKey: "example-widget:conversation-a",
		subject: "user-a",
		tenant: "tenant-a",
		origin: ORIGIN,
		expiresAt: Date.now() + 60_000,
	};
	const unexpected = async () => {
		throw new Error("Unexpected adapter call");
	};
	const backend: EmbeddedCapabilityAdapter = {
		authorize: async (token) => {
			if (token !== "signed") throw new Error("Forbidden");
			return authority;
		},
		readTranscript: unexpected,
		stream: unexpected,
		cancel: unexpected,
		listApprovals: unexpected,
		requestApproval: unexpected,
		resolveApproval: unexpected,
		pin: unexpected,
		metrics: unexpected,
		callPortableTool: unexpected,
		rankPortableTools: unexpected,
		listConversationCapabilities: unexpected,
		attachConversationCapability: unexpected,
		detachConversationCapability: unexpected,
		listConversationArtifactPins: unexpected,
		attachConversationArtifactPin: unexpected,
		detachConversationArtifactPin: unexpected,
		runId: (turnKey) => `runtime:chat:${turnKey}`,
		...overrides,
	};
	return { backend, authority };
}

function connect(backend: EmbeddedCapabilityAdapter, token = "signed") {
	const request = new Request(`${STREAM_URL}/chat/capn`, {
		headers: { Origin: ORIGIN, Upgrade: "websocket" },
	});
	const response = mountEmbeddedCapability(request, backend);
	const socket = (response as Response & { webSocket: WebSocket | null })
		.webSocket;
	if (!socket) throw new Error(`WebSocket upgrade failed: ${response.status}`);
	socket.accept();
	return authenticateEmbeddedSocket(socket, token);
}

describe("embedded Cap'n Web roundtrip", () => {
	it("redacts provider errors that resemble the public expiry signal", async () => {
		const { backend } = adapter({
			readTranscript: async () => {
				throw new Error("Session expired: private-token", {
					cause: "private-cause",
				});
			},
		});
		const session = await connect(backend);
		try {
			await expect(session.readTranscript()).rejects.toMatchObject({
				message: "The embedded capability call failed.",
			});
		} finally {
			session[Symbol.dispose]?.();
		}
	});

	it("blocks transcript reads when reauthorization changes the tenant", async () => {
		const tokens: string[] = [];
		let tenant = "tenant-a";
		const { backend, authority } = adapter({
			authorize: async () => ({ ...authority, tenant }),
			readTranscript: async (token) => {
				tokens.push(token);
				return { messages: [{ role: "user", content: tenant }] };
			},
		});
		const session = await connect(backend);
		try {
			await expect(session.readTranscript()).resolves.toEqual({
				messages: [{ role: "user", content: "tenant-a" }],
			});
			tenant = "tenant-b";
			await expect(session.readTranscript()).rejects.toMatchObject({
				message: "The embedded capability call failed.",
			});
			expect(tokens).toEqual(["signed"]);
		} finally {
			session[Symbol.dispose]?.();
		}
	});

	it("refreshes an idle expired capability before dispatching the turn exactly once", async () => {
		const dispatches: Array<{ token: string; text: string; resume: boolean }> =
			[];
		let credentials = 0;
		const client = createEmbeddedClient(
			async () => ({ streamUrl: STREAM_URL, token: `signed-${++credentials}` }),
			async ({ token }) => {
				const { backend, authority } = adapter({
					authorize: async (provided) => {
						if (provided !== token) throw new Error("Forbidden");
						return authority;
					},
					stream: async (token, { text, resume }) => {
						dispatches.push({ token, text, resume });
						return new Response(
							'id: runtime:1\ndata: {"kind":"done","text":"Hola"}\n\n',
						);
					},
				});
				const session = await connect(backend, token);
				// Expire the authenticated session before its first dispatch.
				if (token === "signed-1") authority.expiresAt = Date.now() - 1;
				return session;
			},
		);
		const answers: unknown[] = [];
		try {
			await client.stream(
				{ clientRequestId: "request_idle_refresh", text: "hola" },
				(frame) => {
					if (frame.event.kind === "done") answers.push(frame.event.text);
				},
			);
			expect(dispatches).toEqual([
				{ token: "signed-2", text: "hola", resume: false },
			]);
			expect(answers).toEqual(["Hola"]);
		} finally {
			client.dispose();
		}
	});

	it("serializes async consumers and resumes the committed cursor without duplicating text", async () => {
		const requests: Array<{
			runId: string;
			resume: boolean;
			lastEventId?: string;
		}> = [];
		const answer = "abcdefghijklmnopqrstuvwx";
		const { backend } = adapter({
			stream: async (_token, { runId, resume, lastEventId }) => {
				requests.push({ runId, resume, lastEventId });
				const start = lastEventId
					? Number(lastEventId.slice(runId.length + 1)) + 1
					: 0;
				// The first subscription drops after twelve frames.
				const end = requests.length === 1 ? 12 : answer.length + 1;
				let body = "";
				for (let index = start; index < end; index++) {
					const event =
						index === answer.length
							? { kind: "done", text: answer }
							: { kind: "delta", text: answer[index] };
					body += `id: ${runId}:${index}\ndata: ${JSON.stringify(event)}\n\n`;
				}
				return new Response(body);
			},
		});
		const client = createEmbeddedClient(
			async () => ({ streamUrl: STREAM_URL, token: "signed" }),
			({ token }) => connect(backend, token),
		);
		const ids: Array<string | null> = [];
		let text = "";
		let active = 0;
		let maximum = 0;
		try {
			await client.stream(
				{ clientRequestId: "ordered-stream", text: "hello" },
				async (frame) => {
					maximum = Math.max(maximum, ++active);
					await new Promise((resolve) => setTimeout(resolve, 1));
					ids.push(frame.id);
					if (frame.event.kind === "delta") text += frame.event.text;
					active--;
				},
			);
			const runId = requests[0]?.runId;
			expect(maximum).toBe(1);
			expect(ids).toEqual(
				Array.from(
					{ length: answer.length + 1 },
					(_, index) => `${runId}:${index}`,
				),
			);
			expect(text).toBe(answer);
			expect(requests).toEqual([
				{ runId, resume: false, lastEventId: undefined },
				{ runId, resume: true, lastEventId: `${runId}:11` },
			]);
		} finally {
			client.dispose();
		}
	});
});
