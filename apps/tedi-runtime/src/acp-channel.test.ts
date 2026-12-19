import assert from "node:assert/strict";
import { DEFAULT_SESSION_KEY } from "@tedix/tedi-session/session-harness";
import { CHAT_MESSAGE_TYPES as TYPES } from "agents/chat";
import { NativeAcpChannel } from "./acp-channel";
import type {
	AcpConnection,
	NativeAcpHost,
	NativeAcpTurnInput,
} from "./acp-connection";

const operationId = "tedix:acp:submit-message:r:u";
const ownedRun = `run:${operationId}`;
const done = '{"kind":"done"}';
const chunk = JSON.stringify({
	kind: "chunk",
	body: JSON.stringify({ type: "text-delta", delta: "hi" }),
});

function socket(id: string) {
	const frames: Record<string, unknown>[] = [];
	return {
		id,
		frames,
		send: (raw: string | ArrayBuffer | ArrayBufferView) => {
			frames.push(JSON.parse(String(raw)));
		},
	};
}

function probe() {
	const data = new Map<string, unknown>();
	const tasks: Promise<unknown>[] = [];
	const inputs: NativeAcpTurnInput[] = [];
	const cancelled: string[] = [];
	const resolutions: unknown[] = [];
	const connection = socket("connection");
	const peers = [connection];
	let clearCount = 0;
	const approval = { approvalId: "a", runId: ownedRun, toolCallId: "tool" };
	const streams = { turn: done, resume: done };
	const bytes = (value: string) =>
		new ReadableStream<Uint8Array>({
			start(controller) {
				// Deliberately split every character, including framing boundaries.
				for (const character of value)
					controller.enqueue(new TextEncoder().encode(character));
				controller.close();
			},
		});
	const storage = {
		async get(key: string) {
			return data.get(key);
		},
		async put(key: string | Record<string, unknown>, value?: unknown) {
			if (typeof key === "string") data.set(key, value);
			else for (const [k, v] of Object.entries(key)) data.set(k, v);
		},
		async delete(keys: string | string[]) {
			for (const key of typeof keys === "string" ? [keys] : keys)
				data.delete(key);
		},
		async list(options: { prefix: string }) {
			return new Map(
				[...data].filter(([key]) => key.startsWith(options.prefix)),
			);
		},
	} as unknown as DurableObjectStorage;
	const facet = {
		historyMessages: async () => [{ id: "secret", role: "user", parts: [] }],
		cancelPiTurn: async () => {},
		clearHistory: async () => {
			clearCount++;
		},
		pendingToolApprovals: async () => [approval],
		resolveToolApproval: async (input: unknown) => {
			resolutions.push(input);
		},
		resumeConfiguredConversationTurn: async () => bytes(`${streams.resume}\n`),
	} as unknown as Awaited<ReturnType<NativeAcpHost["facet"]>>;
	const host: NativeAcpHost = {
		storage,
		identity: () => ({ orgId: "org", tediId: "tedi" }),
		waitUntil: (task) => {
			tasks.push(task);
		},
		connections: () => peers,
		facet: async () => facet,
		runId: (id) => `run:${id}`,
		cancelRun: async (id) => {
			cancelled.push(id);
		},
		streamChatTurn: async (input) => {
			inputs.push(input);
			return new Response(bytes(`data: ${streams.turn}\n\n`));
		},
		onError: () => {},
	};
	const channel = new NativeAcpChannel(host);
	const send = async (type: string, rest: Record<string, unknown> = {}) => {
		await channel.onMessage(connection, JSON.stringify({ type, ...rest }));
		await Promise.all(tasks.splice(0));
	};
	const submit = (
		text = "hello",
		rest: Record<string, unknown> = {},
		id = "r",
	) =>
		send(TYPES.USE_CHAT_REQUEST, {
			id,
			init: {
				method: "POST",
				body: JSON.stringify({
					sessionKey: "session",
					messages: [
						{ id: "u", role: "user", parts: [{ type: "text", text }] },
					],
					...rest,
				}),
			},
		});
	const connect = (
		{
			subject = "owner",
			query = "sessionKey=session",
			approve = true,
			orgId = "org",
			tediId = "tedi",
		} = {},
		peer: AcpConnection = connection,
	) =>
		channel.onConnect(
			peer,
			new Request(`https://runtime/acp?${query}`, {
				headers: {
					"X-Tedi-Auth-Subject": subject,
					"X-Tedi-Auth-OrgId": orgId,
					"X-Tedi-Auth-TediId": tediId,
					"X-Tedix-Can-Approve-Tools": String(approve),
				},
			}),
		);
	return {
		data,
		approval,
		streams,
		inputs,
		cancelled,
		resolutions,
		frames: connection.frames,
		peers,
		channel,
		send,
		submit,
		connect,
		connection,
		clearCount: () => clearCount,
	};
}

{
	const p = probe();
	assert.equal(await p.channel.onMessage(p.connection, "not JSON"), false);
	await assert.rejects(p.submit(), /Authenticated ACP/);
	await p.connect({ query: "conversationId=obsolete" });
	assert.equal(p.data.get("pi:acp:session:connection"), DEFAULT_SESSION_KEY);
	await p.submit();
	assert.deepEqual(p.inputs[0]?.originalUiMessage?.parts, [
		{ type: "text", text: "hello" },
	]);
	assert.equal(p.frames.at(-1)?.done, true);
	assert.equal(p.frames.at(-1)?.error, undefined);
	await assert.rejects(p.submit("changed"), /different immutable input/);
	await assert.rejects(
		p.submit("changed", {}, "new-request"),
		/user id reused/,
	);
	assert.equal(p.inputs.length, 1);
}
{
	const p = probe();
	await p.connect();
	await p.submit();
	await p.submit("hello", {}, "second-request");
	const prefix = `pi:acp:${p.connection.id}:`;
	const peerCancelKey = "pi:acp:connection-peer:r";
	p.data.set(peerCancelKey, p.data.get(`${prefix}r`));
	await p.channel.onClose(p.connection);
	for (const kind of ["identity", "session", "active"])
		assert.equal(p.data.has(`pi:acp:${kind}:connection`), false, kind);
	assert.deepEqual(
		[...p.data.keys()].filter((key) => key.startsWith(prefix)),
		[],
	);
	assert.ok(p.data.has(peerCancelKey));
}
{
	const p = probe();
	await p.connect();
	await assert.rejects(
		p.submit("hello", { trigger: "regenerate-message" }),
		/server-owned/,
	);
	await p.submit();
	await p.submit("hello", { trigger: "regenerate-message" }, "regen");
	assert.equal(p.inputs[1]?.regenerationOf, operationId);
	await assert.rejects(
		p.submit("modified", { trigger: "regenerate-message" }, "regen2"),
		/cannot alter/,
	);
	await assert.rejects(
		p.submit("hello", { clientTools: ["x"] }, "tools"),
		/server-resolved/,
	);
}
{
	const p = probe();
	const resolve = (approved: boolean) =>
		p.send(TYPES.TOOL_APPROVAL, { toolCallId: "tool", approved });
	await p.connect({ approve: false });
	await p.submit();
	await assert.rejects(resolve(true), /operator/);
	await p.connect();
	p.approval.runId = "another-run";
	await assert.rejects(resolve(true), /owned run/);
	p.approval.runId = ownedRun;
	await resolve(false);
	assert.deepEqual(p.resolutions, [
		{ approvalId: "a", approved: false, userId: "owner" },
	]);
	await p.send(TYPES.CHAT_REQUEST_CANCEL, { id: "foreign" });
	assert.deepEqual(p.cancelled, []);
	await p.send(TYPES.CHAT_REQUEST_CANCEL, { id: "r" });
	assert.deepEqual(p.cancelled, [ownedRun]);
}
{
	const p = probe();
	await p.connect();
	assert.deepEqual(p.frames.at(-1)?.messages, [
		{ id: "secret", role: "user", parts: [] },
	]);
	await p.submit();
	for (const identity of [
		{ subject: "other" },
		{ orgId: "foreign" },
		{ tediId: "foreign" },
	]) {
		const peer = socket(`peer-${p.peers.length}`);
		p.peers.push(peer);
		await p.connect(identity, peer);
		if (identity.orgId || identity.tediId)
			assert.deepEqual(peer.frames, [
				{ type: TYPES.CHAT_MESSAGES, messages: [] },
			]);
		peer.frames.length = 0;
	}
	await p.send(TYPES.CHAT_CLEAR);
	assert.equal(p.clearCount(), 1);
	for (const peer of p.peers.slice(1))
		assert.deepEqual(peer.frames, [], peer.id);
	assert.deepEqual(p.frames.at(-1)?.messages, []);
	await p.send(TYPES.STREAM_RESUME_REQUEST);
	assert.equal(p.frames.at(-1)?.type, TYPES.STREAM_RESUME_NONE);
}
{
	const p = probe();
	await p.connect();
	p.streams.turn = chunk;
	await p.submit();
	assert.equal(p.frames.at(-1)?.error, true);
	assert.match(String(p.frames.at(-1)?.body), /without terminal/);
}
{
	const p = probe();
	await p.connect();
	await p.submit();
	await p.connect({ orgId: "foreign" });
	await assert.rejects(
		p.send(TYPES.STREAM_RESUME_REQUEST),
		/Authenticated ACP resume/,
	);
	await p.connect();
	await p.send(TYPES.STREAM_RESUME_REQUEST, { probeId: "probe" });
	assert.equal(p.frames.at(-1)?.id, "r");
	const frameCount = p.frames.length;
	await p.send(TYPES.STREAM_RESUME_ACK, { id: "foreign" });
	assert.equal(p.frames.length, frameCount);
	p.streams.resume = chunk;
	await p.send(TYPES.STREAM_RESUME_ACK, { id: "r" });
	assert.equal(p.frames.at(-1)?.error, true);
	assert.match(String(p.frames.at(-1)?.body), /without terminal/);
	p.streams.resume = done;
	await p.send(TYPES.STREAM_RESUME_ACK, { id: "r" });
	assert.equal(p.frames.at(-1)?.replay, true);
	assert.equal(p.frames.at(-1)?.done, true);
}
