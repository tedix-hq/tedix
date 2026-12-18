import { describe, expect, it } from "vite-plus/test";
import {
	EmbeddedRoot,
	EmbeddedSession,
	scopedTurnKey,
	type EmbeddedCapabilityAdapter,
} from "./embedded-capability";

function fixture() {
	let authorized = true;
	const calls: Array<{ path: string; body: unknown }> = [];
	const authority = {
		sessionKey: "company-8042-user-6190-conversation-1",
		subject: "demo-user",
		tenant: "acme:company-8042",
		origin: "https://www.acme.example",
		expiresAt: Date.now() + 60_000,
	};
	const adapter: EmbeddedCapabilityAdapter = {
		authorize: async (token) => {
			if (!authorized || token !== "valid") throw new Error("Forbidden");
			return authority;
		},
		stream: async () => Response.json({ ok: true }),
		readTranscript: async (token) => {
			calls.push({ path: "readTranscript", body: { token } });
			return { messages: [{ role: "assistant", content: "Welcome back" }] };
		},
		readCompletedTurn: async (token, input) => {
			calls.push({ path: "readCompletedTurn", body: { token, ...input } });
			return { text: "Current answer" };
		},
		cancel: async (_token, turnKey) => {
			calls.push({ path: "cancel", body: { client_request_id: turnKey } });
			return { ok: true };
		},
		listApprovals: async () => ({ ok: true }),
		requestApproval: async (_token, description) => {
			calls.push({ path: "requestApproval", body: { description } });
			return { ok: true };
		},
		resolveApproval: async () => ({ ok: true }),
		pin: async (_token, summary, pageContext) => {
			calls.push({ path: "pin", body: { summary, pageContext } });
			return { ok: true };
		},
		metrics: async (_token, input) => {
			calls.push({ path: "clientMilestones", body: input });
		},
		callPortableTool: async (_token, input) => {
			calls.push({ path: "portableTool", body: input });
			return { ok: true };
		},
		rankPortableTools: async (_token, input) => {
			calls.push({ path: "rankPortableTools", body: input });
			return {
				rankedIds: [...input.callables].reverse(),
				receipt: {
					executionId: "11111111-1111-4111-8111-111111111111",
					usagePersistence: "persisted",
				},
			};
		},
		listConversationCapabilities: async () => ({
			attached: [],
			available: [],
			authority: "context_only",
		}),
		attachConversationCapability: async (_token, input) => {
			calls.push({ path: "attachCapability", body: input });
			return {
				capability: {
					id: "11111111-1111-4111-8111-111111111111",
					capabilityId: input.capabilityId,
					replayName: input.replayName,
					name: "Research",
					slug: "research",
					whyPresent: { type: "user", actorId: "demo-user", attachedAt: "now" },
					authority: "context_only",
				},
			};
		},
		detachConversationCapability: async (_token, referenceId) => {
			calls.push({ path: "detachCapability", body: { referenceId } });
			return { detached: true, referenceId };
		},
		listConversationArtifactPins: async () => ({ pins: [] }),
		attachConversationArtifactPin: async (_token, input) => {
			calls.push({ path: "attachArtifactPin", body: input });
			return {
				pin: {
					id: "33333333-3333-4333-8333-333333333333",
					artifactId: input.artifactId,
					replayName: input.replayName,
					revision: { algorithm: "sha256", digest: "a".repeat(64) },
					artifact: {
						name: "Report",
						kind: "file",
						mimeType: "text/plain",
						uri: "r2://bucket/report",
					},
					state: "active",
					whyPresent: { type: "user", actorId: "demo-user", attachedAt: "now" },
					authority: "context_only",
				},
			};
		},
		detachConversationArtifactPin: async (_token, pinId) => {
			calls.push({ path: "detachArtifactPin", body: { pinId } });
			return { detached: true, pinId };
		},
		runId: (key) => "tedi:chat:" + key,
	};
	return {
		adapter,
		authority,
		calls,
		revoke: () => {
			authorized = false;
		},
	};
}
describe("embedded capability boundary", () => {
	it("rejects malformed milestone batches before forwarding them", async () => {
		const f = fixture();
		const session = new EmbeddedSession(f.adapter, "valid", f.authority);
		const event = {
			eventId: "11111111-1111-4111-8111-111111111111",
			milestone: "failed",
			durationMs: 1,
			phase: "submit",
			errorCode: "timeout",
		} as const;
		const batch = {
			conversationId: "conversation-1",
			clientRequestId: "request-1",
			events: [event],
		};
		for (const field of ["eventId", "phase", "errorCode"] as const) {
			const invalid = {
				...batch,
				events: [{ ...event, [field]: [event[field]] }],
			};
			await expect(session.metrics(invalid)).rejects.toThrow(
				"Invalid client milestone event",
			);
		}
		const extraKey = { ...batch, unexpected: true };
		await expect(session.metrics(extraKey)).rejects.toThrow(
			"Invalid client milestone batch",
		);
		expect(f.calls).toHaveLength(0);

		await session.metrics(batch);
		expect(f.calls).toHaveLength(1);
	});

	it("rejects transcript reads after the tenant changes", async () => {
		const f = fixture();
		const session = new EmbeddedSession(f.adapter, "valid", { ...f.authority });
		f.authority.tenant += "-changed";
		await expect(session.readTranscript()).rejects.toThrow(
			"Session identity changed",
		);
		expect(f.calls).toEqual([]);
	});
	it("never dispatches an operation before successful authentication", async () => {
		const f = fixture();
		const root = new EmbeddedRoot(f.adapter);
		await expect(root.authenticate("invalid")).rejects.toThrow("Forbidden");
		expect(f.calls).toHaveLength(0);
		await expect(root.authenticate("valid")).rejects.toThrow(
			"Authentication unavailable",
		);
		root[Symbol.dispose]();
	});
	it("reauthorizes every call and does not dispatch revoked credentials", async () => {
		const f = fixture();
		const root = new EmbeddedRoot(f.adapter);
		const session = await root.authenticate("valid");
		await session.pin("Approved summary");
		expect(f.calls).toHaveLength(1);
		f.revoke();
		await expect(session.pin("Must not save")).rejects.toThrow("Forbidden");
		expect(f.calls).toHaveLength(1);
		root[Symbol.dispose]();
	});
	it("binds idempotency and cancellation keys to the user and conversation", async () => {
		const f = fixture();
		const key = await scopedTurnKey(f.authority, "request_1234");
		expect(await scopedTurnKey(f.authority, "request_1234")).toBe(key);
		expect(
			await scopedTurnKey(
				{ ...f.authority, tenant: "acme:company-1" },
				"request_1234",
			),
		).not.toBe(key);
		const root = new EmbeddedRoot(f.adapter);
		const session = await root.authenticate("valid");
		await session.cancel("request_1234");
		expect(f.calls[0]).toEqual({
			path: "cancel",
			body: { client_request_id: key },
		});
		await expect(
			session.stream(
				{
					text: "test",
					clientRequestId: "request_1234",
					resume: true,
					lastEventId: "foreign:chat:run:1",
				},
				async () => {},
			),
		).rejects.toThrow("Cursor");
		expect(f.calls).toHaveLength(1);
		root[Symbol.dispose]();
	});
	it("refuses operations after expiry and after disposal", async () => {
		const f = fixture();
		const root = new EmbeddedRoot(f.adapter);
		const session = await root.authenticate("valid");
		f.authority.expiresAt = Date.now() - 1;
		await expect(session.listApprovals()).rejects.toThrow("Session expired");
		root[Symbol.dispose]();
		expect(f.calls).toHaveLength(0);
	});
});
