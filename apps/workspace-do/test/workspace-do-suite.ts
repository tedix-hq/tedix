import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { grantOsWorkspaceAccess } from "@tedix/db/queries/os-collaborators/access-grants";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { expect } from "vite-plus/test";
import type { ConversationWorkLink } from "@tedix/api-contract/schemas/workspace-work-chat";
import {
	chatImportProviderName,
	T3_CHAT_PROVIDER,
} from "@tedix/api-contract/schemas/chat-import";
import type { WorkspaceScope } from "../src/env";
import type { WorkspaceDO } from "../src/do";
import type { WorkspaceDO as WorkspaceFixture } from "./worker";
import type { WorkspaceRpc } from "../src/workspace-rpc";
import { personChatsName } from "../src/person-chats";
import {
	piApprovalKey,
	workspacePiFacet,
	type PiApprovalRegistration,
} from "../src/workspace-pi-alarm";
import {
	scope,
	testEnv,
	type Stub,
	workspace,
	seedWorkspaceApprovalPreference,
	sendUserTurn,
	conversationEvents,
	fixtureSql,
	ofType,
	workspaceChat,
	storeOutputFixture,
	createOutputFixture,
	openWorkspaceSocket,
	collectFrames,
	seedWorkspaceRows,
	newWorkspaceScope,
	privateTo,
	seedOutputs,
	coreSql,
} from "./storage-fence-setup";

export async function newWorkspace(visibility: "org" | "private" = "org") {
	const own = await newWorkspaceScope();
	if (visibility === "private") await privateTo(own, "u1");
	return { own, ...workspaceChat(own) };
}

export async function transferWorkspaces() {
	const source = { ...scope, workspaceId: crypto.randomUUID() };
	const target = { ...scope, workspaceId: crypto.randomUUID() };
	await seedWorkspaceRows([source, target]);
	return { source, target, from: workspace(source), to: workspace(target) };
}

export function personIndex(userId: string) {
	const owner = { organizationId: scope.organizationId, userId };
	return {
		owner,
		index: durableObjectStubByName(
			testEnv.WORKSPACE,
			testEnv,
			personChatsName(owner),
		) as unknown as WorkspaceRpc,
	};
}

/** Every tool result the model received in the conversation, as JSON text. */
export async function toolResults(
	ws: Stub,
	resultScope: WorkspaceScope,
	conversationId: string,
) {
	return JSON.stringify(
		(await ws.readMessages(resultScope, conversationId)).filter(
			(message) => message.role === "toolResult",
		),
	);
}

/** The value the conversation's code step returned, parsed from its result. */
export async function codeReturn(
	ws: Stub,
	codeScope: WorkspaceScope,
	conversationId: string,
	turnId?: string,
) {
	const step = (await conversationEvents(ws, codeScope, conversationId)).find(
		(event) =>
			event.type === "step.finished" &&
			event.stepId.startsWith("tool:") &&
			(!turnId || event.turnId === turnId),
	);
	expect(step).toMatchObject({ status: "ok" });
	return JSON.parse(
		step?.type === "step.finished"
			? (step.result ?? "").replace("return value:\n", "")
			: "{}",
	);
}

/** Every synthetic billing figure the fixtures and scripts below use, never a clock time. */
export const FIGURES = /(?<!\d\d:)(?:27\.31|72\.69|412\.77)/;

/** Everything a reader, search or the model gets from one chat, as text. */
export async function chatText(
	ws: Stub,
	own: WorkspaceScope,
	conversationId: string,
	turnIds: string[],
	viewer = "u2",
) {
	// A colleague without billing access.
	await fixtureSql(
		"INSERT INTO organization_members (id, organization_id, user_id, email, role, status, kind) VALUES ('fixture-u2', ?, 'u2', 'u2@example.test', 'member', 'active', 'human') ON CONFLICT DO NOTHING",
		own.organizationId,
	).run();
	const socket = await openWorkspaceSocket(ws, own, viewer);
	const replay = collectFrames(socket, 10_000);
	replay.send({ type: "subscribe", conversationId, cursor: null });
	await replay.got({ type: "caught_up", conversationId });
	socket.close();
	return JSON.stringify([
		replay.frames,
		await ws.readEvents(own, { conversationId }),
		await ws.readMessages(own, conversationId),
		await Promise.all(turnIds.map((id) => ws.readTurn(own, id))),
		await ws.listConversations(own),
		await runInDurableObject(ws, (_instance, { storage }) => [
			storage.sql.exec("SELECT * FROM binding_calls").toArray(),
			storage.kv.get(`compaction:${conversationId}`) ?? null,
		]),
	]);
}

export const NOTICE =
	"This answer used billing figures, so it is no longer shown in the chat. People with billing access can see them on [Usage](/usage).";

/** Leaves one turn and its chat's summary as an earlier upgrade did. */
export function withheldByVersion(
	version: 13 | 15,
	storage: DurableObjectStorage,
	{ conversationId, turnId }: { conversationId: string; turnId: string },
	summary: string,
) {
	const { sql } = storage;
	const at = new Date().toISOString();
	const keep = (source: string, key: string, record: string, turn = true) =>
		sql.exec(
			"INSERT INTO withheld_records (conversation_id, turn_id, source, source_key, record, withheld_at) VALUES (?, ?, ?, ?, ?, ?)",
			conversationId,
			turn ? turnId : null,
			source,
			key,
			record,
			at,
		);
	for (const { seq, body } of sql
		.exec<{ seq: number; body: string }>(
			"SELECT seq, body FROM events WHERE turn_id = ? AND type IN ('step.finished', 'assistant.delta', 'assistant.done')",
			turnId,
		)
		.toArray()) {
		keep("events", String(seq), body);
		sql.exec(
			"UPDATE events SET body = json_remove(json_set(body, '$.text', ?), '$.result') WHERE seq = ?",
			NOTICE,
			seq,
		);
	}
	const messages = sql
		.exec<{ seq: number; message: string }>(
			"SELECT seq, message FROM messages WHERE turn_id = ? AND json_extract(message, '$.role') != 'user'",
			turnId,
		)
		.toArray();
	expect(messages.length).toBeGreaterThan(0);
	for (const [index, { seq, message }] of messages.entries()) {
		keep("messages", String(seq), message);
		if (index) sql.exec("DELETE FROM messages WHERE seq = ?", seq);
		else
			sql.exec(
				"UPDATE messages SET message = json_set(message, '$.content', json(?)) WHERE seq = ?",
				JSON.stringify([{ type: "text", text: NOTICE }]),
				seq,
			);
	}
	const { text } = sql
		.exec<{ text: string }>("SELECT text FROM turns WHERE turn_id = ?", turnId)
		.one();
	keep("turns", turnId, text);
	sql.exec("UPDATE turns SET text = ? WHERE turn_id = ?", NOTICE, turnId);
	for (const call of sql
		.exec<{ call_key: string; result: string }>(
			"SELECT call_key, result FROM binding_calls WHERE turn_id = ?",
			turnId,
		)
		.toArray()) {
		keep("binding_calls", call.call_key, call.result);
		sql.exec(
			"UPDATE binding_calls SET result = NULL WHERE turn_id = ? AND call_key = ?",
			turnId,
			call.call_key,
		);
	}
	const key = `compaction:${conversationId}`;
	keep("compaction", key, summary, false);
	storage.kv.put(
		key,
		"The summary of earlier messages in this conversation is withheld because it could contain billing figures. Ask the person to repeat anything you need from before.",
	);
	sql.exec(
		"UPDATE workspace_schema_version SET version = ?, applied_at = ?",
		version,
		at,
	);
}

/** "more" asks the caller to call again, as when a report turn ends meanwhile. */
export async function deliverWorkChanges(
	ws: ReturnType<typeof workspace>,
	link: ConversationWorkLink,
) {
	let outcome = await ws.deliverConversationWorkChanges(link);
	for (let i = 0; outcome === "more" && i < 5; i++)
		outcome = await ws.deliverConversationWorkChanges(link);
	return outcome;
}

export function seedQuestionRecipients() {
	return coreSql.batch([
		fixtureSql(
			"UPDATE organization_members SET user_id = 'u1-id' WHERE organization_id = ? AND user_id = 'u1'",
			scope.organizationId,
		),
		fixtureSql(
			"INSERT INTO organization_members (id, organization_id, user_id, email, role, status, kind) VALUES (?, ?, 'colleague-id', 'colleague@example.test', 'member', 'active', 'human')",
			crypto.randomUUID(),
			scope.organizationId,
		),
		fixtureSql(
			signInIdentities({ "u1-id": "u1", "colleague-id": "colleague" }),
		),
	]);
}

/** A project row; `lead` names the tedi that leads it. */
export function projectRow(
	organizationId: string,
	project: {
		id: string;
		key: string;
		name: string;
		status?: string;
		lead?: string;
	},
) {
	const now = new Date().toISOString();
	return fixtureSql(
		"INSERT INTO projects (id, org_id, key, name, status, lead_tedi_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		project.id,
		organizationId,
		project.key,
		project.name,
		project.status ?? "active",
		project.lead ?? null,
		now,
		now,
	);
}

/** A proposed coding Work Item in a project. */
export function proposedItem(id: string, projectId: string, title: string) {
	const now = new Date().toISOString();
	return fixtureSql(
		"INSERT INTO work_items (admission_spec_revision, id, org_id, project_id, title, disposition, work_kind, created_at, updated_at) VALUES ('seed', ?, ?, ?, ?, 'proposed', 'coding', ?, ?)",
		id,
		scope.organizationId,
		projectId,
		title,
		now,
		now,
	);
}

/** Parked: nothing here runs the turn and it waits for the decision. */
export async function expectParked(
	ws: ReturnType<typeof workspace>,
	turnId: string,
) {
	await expect
		.poll(() =>
			runInDurableObject(ws, (instance) => {
				const { running, store } = (instance as WorkspaceDO)["svc"];
				return (
					!running.has(turnId) &&
					store.get<PiApprovalRegistration>(piApprovalKey(turnId))?.pending
				);
			}),
		)
		.toBe(true);
}

/** A Pi turn that stopped to wait for a person to accept its staged document. */
export async function parkedPiTurn(tediId?: string) {
	const own = { ...scope, workspaceId: "pilot-scripts" };
	await seedWorkspaceRows([own]);
	await privateTo(own, "u1");
	if (tediId)
		await fixtureSql(
			"UPDATE tedis SET status = 'active' WHERE id = ?",
			tediId,
		).run();
	const chat = workspaceChat(own);
	const { ws, run, chatEvents } = chat;
	await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
	await ws.outputQuery(own, { op: "initialize" });
	const started = await run(
		"Stage a document.",
		`export default async ({ outputs }) => outputs.create({ title: "Parked document", content: { kind: "document", blocks: [] } })`,
		{ tediId },
	);
	const [card] = ofType(
		await chatEvents(started.conversationId),
		"approval.requested",
	);
	await ws.scriptModel(own, [
		{ waitForApprovalId: card!.approvalId, reply: "Waiting for approval." },
		{ text: "The document is ready." },
	]);
	const paused = await sendUserTurn(ws, own, "Wait for the approval.", {
		conversationId: started.conversationId,
		tediId,
	});
	const registration = () =>
		runInDurableObject(ws, (instance) => {
			const { store } = (instance as WorkspaceDO)["svc"];
			return store.get<PiApprovalRegistration>(piApprovalKey(paused.turnId));
		});
	await expectParked(ws, paused.turnId);
	const wake = () =>
		runInDurableObject(ws, (instance) => {
			const { store } = (instance as WorkspaceDO)["svc"];
			return workspacePiFacet(
				(instance as unknown as { ctx: DurableObjectState }).ctx,
				paused.conversationId,
			).notifyApproval(
				paused.turnId,
				store.get<PiApprovalRegistration>(piApprovalKey(paused.turnId))!,
			);
		});
	const send = (turnId: string, text: string) =>
		sendUserTurn(ws, own, text, {
			turnId,
			conversationId: paused.conversationId,
		});
	return { ...chat, own, card: card!, paused, wake, send, registration };
}

/** An active tedi row; an empty owner makes it the organization's. */
export function tediRow(
	organizationId: string,
	id: string,
	name: string,
	owner = "",
) {
	const now = "2026-11-20T10:00:00.000Z";
	return fixtureSql(
		`INSERT INTO tedis (id, organization_id, name, slug, scope, owner_user_id, status, isolate_agent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?) ON CONFLICT (id) DO UPDATE SET organization_id = excluded.organization_id, name = excluded.name, slug = excluded.slug, scope = excluded.scope, owner_user_id = excluded.owner_user_id, status = excluded.status, isolate_agent_id = excluded.isolate_agent_id, created_at = excluded.created_at, updated_at = excluded.updated_at`,
		id,
		organizationId,
		name,
		id,
		owner ? "personal" : "organization",
		owner,
		`${id}-object`,
		now,
		now,
	);
}

/** The source whose earlier imports were stored as ChatGPT. */
export const threadSourceName = chatImportProviderName(T3_CHAT_PROVIDER);

export async function documentTransferFixture() {
	const { source, target, from, to } = await transferWorkspaces();
	await from.outputQuery(source, { op: "initialize" });
	const outputId = crypto.randomUUID();
	const body = await storeOutputFixture(source, {
		kind: "document",
		blocks: [],
	});
	await createOutputFixture(from, source, {
		id: outputId,
		revisionId: `${outputId}-1`,
		title: "Transfer",
		kind: "document",
		body,
		status: "active",
	});
	const nextBody = await storeOutputFixture(source, {
		kind: "document",
		blocks: [{ type: "paragraph", text: "Second revision" }],
	});
	const revised = await from.outputQuery(source, {
		op: "revise",
		params: {
			id: `${outputId}-2`,
			organizationId: source.organizationId,
			outputId,
			...nextBody,
			createdByKind: "user",
			createdById: "u1",
			expectedRevision: 1,
		},
	});
	expect(revised.ok).toBe(true);
	return {
		source,
		target,
		from,
		to,
		body,
		transfer: {
			transferId: crypto.randomUUID(),
			outputId,
			sourceWorkspaceId: source.workspaceId,
			targetWorkspaceId: target.workspaceId,
		},
	};
}

/** u1's private workspace, shared to fictional-builder (build) and fictional-user (use). */
export async function sharedPrivateWorkspace() {
	const { own: privateScope, ws } = await newWorkspace("private");
	await grantOsWorkspaceAccess(coreSql.db, {
		...privateScope,
		now: "2026-11-15T00:00:00Z",
		edges: (
			[
				["fictional-builder", "build"],
				["fictional-user", "use"],
			] as const
		).map(([targetUserId, role]) => ({
			kind: "user" as const,
			targetUserId,
			targetEmail: null,
			targetName: null,
			sharerUserId: "u1",
			role,
		})),
	});
	await seedOutputs(ws, privateScope);
	return { ws, privateScope };
}

/** Runs the pending alarm to its end, also when workerd has already started it. */
export async function finishAlarm(ws: ReturnType<typeof workspace>) {
	if (await runDurableObjectAlarm(ws)) return;
	await runInDurableObject(ws, (instance) =>
		(instance as WorkspaceFixture).alarmFinished(),
	);
}
