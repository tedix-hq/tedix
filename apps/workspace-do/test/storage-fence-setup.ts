import { runInDurableObject, env, reset } from "cloudflare:test";
import { beforeEach, expect, vi } from "vite-plus/test";
import type { WorkspaceMachineResult } from "@tedix/api-contract/schemas/workspace-machine";
import { type ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import { tenantStoreStub } from "@tedix/db/tenant-store/router";
import { createDbQueryClient } from "@tedix/db/query-client";
import { storeOutputBody } from "../src/data-port-outputs";
import { TenantDataPort } from "../src/data-port-tenant";
import { workspaceFileKey } from "@tedix/api-contract/schemas/workspace-files";
import { createOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import type { TenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import { validateWorkspaceAppSource } from "../src/sandbox";
import type { WorkspaceEnv, WorkspaceScope } from "../src/env";
import type { WorkspaceDO } from "../src/do";
import type { WorkspaceRpc } from "../src/workspace-rpc";
import {
	type ScriptStep,
	type WorkspaceDO as FixtureWorkspaceDO,
} from "./worker";
import { workerCorePostgres } from "@tedix/db/test/worker-postgres";

export const coreSql = workerCorePostgres(
	(env as unknown as { CORE_DATABASE_URL: string }).CORE_DATABASE_URL,
);

beforeEach(async () => {
	// Worker Vitest isolates each file; scenarios in a file reuse fixture IDs.
	await reset();
	await coreSql.reset();
});

// Opt-in fixtures for suites that exercise workspace RPC and chat.
export const scope: WorkspaceScope = {
	organizationId: "org_test",
	workspaceId: "11111111-1111-4111-8111-111111111111",
};
export const testEnv = env as unknown as WorkspaceEnv & {
	TEDI_AGENT: DurableObjectNamespace;
};

type FixtureMethod = Exclude<keyof FixtureWorkspaceDO, keyof WorkspaceDO>;
export type Stub = DurableObjectStub &
	WorkspaceRpc & {
		[K in FixtureMethod]: (
			...args: Parameters<FixtureWorkspaceDO[K]>
		) => Promise<Awaited<ReturnType<FixtureWorkspaceDO[K]>>>;
	};

/** Write raw store rows once for a test; the store has no RPC that accepts them. */
export async function insertRows(
	ws: Stub,
	batch: { table: string; rows: Record<string, string | number | null>[] },
) {
	await runInDurableObject(ws, (_instance, state) => {
		for (const row of batch.rows) {
			const columns = Object.keys(row);
			state.storage.sql.exec(
				`INSERT OR IGNORE INTO "${batch.table}" (${columns.map((c) => `"${c}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
				...columns.map((column) => row[column] ?? null),
			);
		}
	});
}

export function workspace(workspaceScope = scope): Stub {
	return tenantStoreStub(
		testEnv.WORKSPACE,
		testEnv,
		workspaceScope,
	) as unknown as Stub;
}

/** The mode u1's chats use in this workspace until a test picks another; the test worker applies it. */
export function seedWorkspaceApprovalPreference(ws: Stub, mode: ApprovalMode) {
	return runInDurableObject(ws, (_instance, state) => {
		state.storage.kv.put("test:approval-mode:u1", mode);
	});
}

export function sendUserTurn(
	ws: Stub,
	workspaceScope: WorkspaceScope,
	text: string,
	options: Omit<
		Parameters<Stub["sendTurn"]>[1],
		"actorId" | "actorKind" | "text"
	> = {},
) {
	return ws.sendTurn(workspaceScope, {
		...options,
		actorId: "u1",
		actorKind: "user",
		text,
	});
}

export function conversationEvents(
	ws: Stub,
	scope: WorkspaceScope,
	conversationId: string,
) {
	return ws.readEvents(scope, { conversationId });
}

export function decideAsSender(
	ws: Stub,
	scope: WorkspaceScope,
	approvalId: string,
	decision: "approve" | "deny" = "approve",
) {
	return ws.decideApproval(scope, { approvalId, decision, by: "u1" });
}

export function scriptTool(
	ws: Stub,
	scope: WorkspaceScope,
	code: string,
	text: string,
) {
	return ws.scriptModel(scope, [{ code }, { text }]);
}

export function expectMatch(
	items: unknown,
	...matches: Record<string, unknown>[]
) {
	expect(items).toEqual(
		expect.arrayContaining(
			matches.map((match) => expect.objectContaining(match)),
		),
	);
}

// Handle a Workers RPC rejection in the same async frame as the invocation.
export async function expectRpcFailure(
	operation: () => Promise<unknown>,
	message: string,
) {
	try {
		await operation();
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		expect(error.message).toContain(message);
		return;
	}
	throw new Error(`Expected RPC to fail with "${message}"`);
}

export async function expectFinished(
	ws: Stub,
	scope: WorkspaceScope,
	turnId: string,
	text?: string,
) {
	expect(await ws.awaitTurn(scope, turnId, 20_000)).toMatchObject(
		text === undefined ? { status: "finished" } : { status: "finished", text },
	);
}

/** The turn answered, or its script waits for a person's decision. */
export async function expectSettled(
	ws: Stub,
	scope: WorkspaceScope,
	turnId: string,
) {
	const outcome = await ws.awaitTurn(scope, turnId, 20_000);
	if (!outcome.waitingForApproval)
		expect(outcome).toMatchObject({ status: "finished" });
}

function sendFromNotes(ws: Stub, scope: WorkspaceScope, text: string) {
	return sendUserTurn(ws, scope, text, { fromAppId: "notes" });
}

export function fixtureSql(query: string, ...parameters: unknown[]) {
	return coreSql.statement(query, ...parameters);
}

export async function runScriptedTurn(
	ws: Stub,
	scope: WorkspaceScope,
	text: string,
	steps: ScriptStep[],
	options?: Parameters<typeof sendUserTurn>[3],
) {
	await ws.scriptModel(scope, steps);
	const started = await sendUserTurn(ws, scope, text, options);
	await ws.awaitTurn(scope, started.turnId, 20_000);
	return started;
}

/** Runs a turn until it answers or waits for a decision. */
export async function runSettledTurn(
	ws: Stub,
	scope: WorkspaceScope,
	text: string,
	steps: ScriptStep[],
	options?: Parameters<typeof sendUserTurn>[3],
) {
	await ws.scriptModel(scope, steps);
	const started = await sendUserTurn(ws, scope, text, options);
	await expectSettled(ws, scope, started.turnId);
	return started;
}

export function outputHistory(
	ws: Stub,
	scope: WorkspaceScope,
	outputId: string,
) {
	return ws.outputQuery(scope, { op: "history", outputId });
}

type WithType<T, K extends string> = [Extract<T, { type: K }>] extends [never]
	? T & { type: K }
	: Extract<T, { type: K }>;

export function firstOfType<T extends object, const K extends string>(
	events: T[],
	type: K,
) {
	return events.find(
		(event): event is WithType<T, K> => "type" in event && event.type === type,
	);
}

export function ofType<T extends object, const K extends string>(
	events: T[],
	type: K,
) {
	return events.filter(
		(event): event is WithType<T, K> => "type" in event && event.type === type,
	);
}

export function runCode(
	ws: Stub,
	scope: WorkspaceScope,
	question: string,
	code: string,
	options?: Parameters<typeof sendUserTurn>[3],
) {
	return runSettledTurn(
		ws,
		scope,
		question,
		[{ code }, { text: "Done." }],
		options,
	);
}

export function workspaceChat(scope: WorkspaceScope) {
	const ws = workspace(scope);
	type Options = Parameters<typeof sendUserTurn>[3];
	return {
		ws,
		send: (text: string, options?: Options) =>
			sendUserTurn(ws, scope, text, options),
		chatEvents: (id: string) => conversationEvents(ws, scope, id),
		decide: (id: string, decision?: "approve" | "deny") =>
			decideAsSender(ws, scope, id, decision),
		run: (text: string, code: string, options?: Options) =>
			runCode(ws, scope, text, code, options),
		played: (text: string, steps: ScriptStep[], options?: Options) =>
			runScriptedTurn(ws, scope, text, steps, options),
		answered: (text: string, steps: ScriptStep[], options?: Options) =>
			runSettledTurn(ws, scope, text, steps, options),
		toolScript: (code: string, text: string) =>
			scriptTool(ws, scope, code, text),
		finished: (id: string, text?: string) =>
			expectFinished(ws, scope, id, text),
	};
}

export function readOutput(
	ws: Stub,
	workspaceScope: WorkspaceScope,
	outputId: string,
) {
	return ws.outputQuery(workspaceScope, { op: "get", outputId });
}

export function studioMachine(
	tool:
		| "open_workspace"
		| "push_branch"
		| "run_command"
		| "terminal_open"
		| "terminal_write",
	lastSeenAt: string,
	...otherTools: "stop_command"[]
): WorkspaceMachineResult {
	return {
		status: "machines",
		machines: [
			{
				machineName: "Studio",
				executors: [],
				lastSeenAt,
				cliVersion: null,
				machineTools: [tool, ...otherTools],
				online: true,
				ownedBySender: true,
			},
		],
	};
}

export function appReadPort(db: ReturnType<typeof createDbQueryClient>) {
	return new TenantDataPort({
		...scope,
		tenant: {} as TenantStoreDb,
		core: db,
		bucket: testEnv.R2_BUCKET,
		workspaceFiles: testEnv.SKILL_ARTIFACTS,
		actorKind: "user",
		validateAppSource: (files, date) =>
			validateWorkspaceAppSource(testEnv.LOADER, files, date),
		assertWorkspaceAuthority: async () => {},
		commitResource: async () => {
			throw new Error("Unexpected resource write");
		},
		commitOutput: async () => {
			throw new Error("Unexpected output write");
		},
		notifyOutputRevision: async () => {},
	});
}

export function storeOutputFixture(scope: WorkspaceScope, content: unknown) {
	return storeOutputBody(
		testEnv.R2_BUCKET,
		scope.organizationId,
		JSON.stringify(content),
	);
}

export function createOutputFixture(
	ws: Stub,
	workspaceScope: WorkspaceScope,
	fixture: {
		id: string;
		revisionId: string;
		title: string;
		kind: "document" | "sheet" | "presentation";
		body: Awaited<ReturnType<typeof storeOutputBody>>;
		status?: "active";
		at?: string;
		accessEnvelope?: string | null;
		agentTurnId?: string;
	},
) {
	const {
		id,
		revisionId,
		title,
		kind,
		body,
		status,
		at,
		accessEnvelope,
		agentTurnId,
	} = fixture;
	const author = { createdByKind: "user", createdById: "u1" } as const;
	return ws.outputQuery(workspaceScope, {
		op: "create",
		output: {
			...workspaceScope,
			...author,
			id,
			title,
			kind,
			status,
			currentRevisionId: revisionId,
			createdAt: at,
			updatedAt: at,
		},
		revision: {
			...body,
			...author,
			organizationId: workspaceScope.organizationId,
			id: revisionId,
			outputId: id,
			revision: 1,
			content: "",
			createdAt: at,
			accessEnvelope,
			agentTurnId,
		},
	});
}

export function linkFixtureProject(scope: WorkspaceScope, projectId = "proj1") {
	return fixtureSql(
		"INSERT INTO os_workspace_projects (id, organization_id, workspace_id, project_id, status, created_by_kind, created_by_id, created_at) VALUES (?, ?, ?, ?, 'active', 'user', 'u1', ?)",
		crypto.randomUUID(),
		scope.organizationId,
		scope.workspaceId,
		projectId,
		new Date().toISOString(),
	).run();
}

export async function seedUpload(
	scope: WorkspaceScope,
	filename: string,
	mimeType: string,
	content: string | Uint8Array,
	flags: { mimeValidated?: boolean; chatOnly?: true; chatReady?: true } = {},
) {
	const resourceId = crypto.randomUUID();
	const now = new Date().toISOString();
	const key = workspaceFileKey(
		scope.organizationId,
		scope.workspaceId,
		resourceId,
	);
	await testEnv.SKILL_ARTIFACTS.put(key, content);
	await testEnv.SKILL_ARTIFACTS.put(
		`${key}.json`,
		JSON.stringify({
			...scope,
			...flags,
			resourceId,
			filename,
			mimeType,
			uploadId: "fixture",
			size:
				typeof content === "string"
					? new TextEncoder().encode(content).length
					: content.length,
			createdByKind: "user",
			createdById: "u1",
			createdAt: now,
			expiresAt: now,
		}),
	);
	return { resourceId, key };
}

export async function seedAppStorage() {}

export async function openWorkspaceSocket(
	ws: Stub,
	scope: WorkspaceScope,
	actorId = "u1",
	url = "https://workspace.test/subscribe",
) {
	const response = await ws.fetch(
		new Request(url, {
			headers: {
				Upgrade: "websocket",
				"X-Workspace-Org": scope.organizationId,
				"X-Workspace-Id": scope.workspaceId,
				"X-Workspace-Actor-Id": actorId,
			},
		}),
	);
	if (!response.webSocket) throw new Error("Missing workspace socket");
	return response.webSocket;
}

export function collectFrames(socket: WebSocket, timeout?: number) {
	const frames: Record<string, unknown>[] = [];
	socket.addEventListener("message", (event) => {
		frames.push(JSON.parse(String(event.data)));
	});
	socket.accept();
	const got = (frame: Record<string, unknown>) =>
		vi.waitFor(() => expectMatch(frames, frame), { timeout });
	const send = (frame: Record<string, unknown>) =>
		socket.send(JSON.stringify(frame));
	return { frames, got, send };
}

export async function socketFramesUntil(
	socket: WebSocket,
	done: (frame: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>[]> {
	const frames: Record<string, unknown>[] = [];
	return new Promise((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error("WebSocket replay timed out")),
			5_000,
		);
		socket.addEventListener("message", (event) => {
			const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
			frames.push(frame);
			if (done(frame)) {
				clearTimeout(timer);
				resolve(frames);
			}
		});
		socket.accept();
	});
}

export async function rejectedSocketTurn(
	ws: Stub,
	attachments: unknown,
	turnId: string,
	requestScope = scope,
	actorId = "u1",
) {
	const socket = await openWorkspaceSocket(ws, requestScope, actorId);
	try {
		const rejected = socketFramesUntil(
			socket,
			(frame) => frame.type === "error",
		);
		socket.send(
			JSON.stringify({
				type: "send_turn",
				clientTurnId: turnId,
				conversationId: null,
				text: "Read this",
				attachments,
			}),
		);
		return (await rejected).at(-1)!;
	} finally {
		socket.close(1000, "test complete");
	}
}

export async function seedCore() {
	const now = "2026-11-07T10:00:00.000Z";
	await coreSql.batch([
		fixtureSql(
			"INSERT INTO organization_members (id, organization_id, user_id, email, role, status, kind) VALUES (?, ?, 'u1', 'u1@example.test', 'member', 'active', 'human') ON CONFLICT (id) DO UPDATE SET organization_id = excluded.organization_id, user_id = excluded.user_id, email = excluded.email, role = excluded.role, status = excluded.status, kind = excluded.kind",
			`fixture-u1-${scope.organizationId}`,
			scope.organizationId,
		),
		fixtureSql(
			`INSERT INTO os_workspaces (id, organization_id, name, description, status, created_by_kind, created_by_id, created_at, updated_at, visibility) VALUES (?, ?, ?, ?, 'active', 'user', 'u1', ?, ?, 'org') ON CONFLICT (id) DO UPDATE SET organization_id = excluded.organization_id, name = excluded.name, description = excluded.description, status = excluded.status, created_by_kind = excluded.created_by_kind, created_by_id = excluded.created_by_id, created_at = excluded.created_at, updated_at = excluded.updated_at, visibility = excluded.visibility`,
			scope.workspaceId,
			scope.organizationId,
			"Programme workspace",
			"Challenge tracking",
			now,
			now,
		),
		fixtureSql(
			`INSERT INTO os_workspace_projects (id, organization_id, workspace_id, project_id, status, created_by_kind, created_by_id, created_at) VALUES ('wp1', ?, ?, 'proj1', 'active', 'user', 'u1', ?) ON CONFLICT (id) DO UPDATE SET organization_id = excluded.organization_id, workspace_id = excluded.workspace_id, project_id = excluded.project_id, status = excluded.status, created_by_kind = excluded.created_by_kind, created_by_id = excluded.created_by_id, created_at = excluded.created_at`,
			scope.organizationId,
			scope.workspaceId,
			now,
		),
		...[
			["w1", "Open one", "accepted"],
			["w2", "Open two", "accepted"],
			["w3", "Open three", "proposed"],
			["w4", "Done", "completed"],
			["w5", "Dropped", "cancelled"],
		].map(([id, title, disposition]) =>
			fixtureSql(
				`INSERT INTO work_items (admission_spec_revision, id, org_id, project_id, title, disposition, work_kind, created_at, updated_at) VALUES ('seed', ?, ?, 'proj1', ?, ?, 'coding', ?, ?) ON CONFLICT (id) DO UPDATE SET org_id = excluded.org_id, project_id = excluded.project_id, title = excluded.title, disposition = excluded.disposition, work_kind = excluded.work_kind, created_at = excluded.created_at, updated_at = excluded.updated_at`,
				id,
				scope.organizationId,
				title,
				disposition,
				now,
				now,
			),
		),
		fixtureSql(
			`INSERT INTO projects (id, org_id, key, name, objective_id, created_at, updated_at) VALUES ('proj1', ?, 'PRG', 'Programme', 'obj1', ?, ?) ON CONFLICT (id) DO UPDATE SET org_id = excluded.org_id, key = excluded.key, name = excluded.name, objective_id = excluded.objective_id, created_at = excluded.created_at, updated_at = excluded.updated_at`,
			scope.organizationId,
			now,
			now,
		),
		fixtureSql(
			`INSERT INTO tedis (id, organization_id, name, slug, scope, isolate_agent_id, created_at, updated_at) VALUES ('tedi1', ?, 'Guest', 'guest', 'organization', 'tedi-object-1', ?, ?) ON CONFLICT (id) DO UPDATE SET organization_id = excluded.organization_id, name = excluded.name, slug = excluded.slug, scope = excluded.scope, isolate_agent_id = excluded.isolate_agent_id, created_at = excluded.created_at, updated_at = excluded.updated_at`,
			scope.organizationId,
			now,
			now,
		),
	]);
}

/**
 * A store that already took its directory: it owns its files and holds the
 * workspace row and the resources the shared database still projects.
 */
export async function adoptStoreDirectory(
	ws: Stub,
	workspaceScope: WorkspaceScope,
) {
	await ws.outputQuery(workspaceScope, { op: "initialize" });
	const { results } = await fixtureSql(
		"SELECT * FROM os_workspace_resources WHERE organization_id = ? AND workspace_id = ?",
		workspaceScope.organizationId,
		workspaceScope.workspaceId,
	).all();
	// The object keeps JSON as text.
	const rows = results.map((row) =>
		Object.fromEntries(
			Object.entries(row).map(([column, value]) => [
				column,
				value !== null && typeof value === "object"
					? JSON.stringify(value)
					: (value as string | number | null),
			]),
		),
	);
	await insertRows(ws, { table: "os_workspace_resources", rows });
}

export async function seedWorkspaceRows(scopes: WorkspaceScope[]) {
	const now = "2026-11-07T10:00:00.000Z";
	await coreSql.batch(
		[...new Set(scopes.map((s) => s.organizationId))].map((organizationId) =>
			fixtureSql(
				"INSERT INTO organization_members (id, organization_id, user_id, email, role, status, kind) VALUES (?, ?, 'u1', 'u1@example.test', 'member', 'active', 'human') ON CONFLICT (id) DO UPDATE SET organization_id = excluded.organization_id, user_id = excluded.user_id, email = excluded.email, role = excluded.role, status = excluded.status, kind = excluded.kind",
				`fixture-u1-${organizationId}`,
				organizationId,
			),
		),
	);
	await coreSql.batch(
		scopes.map((workspaceScope) =>
			fixtureSql(
				`INSERT INTO os_workspaces (id, organization_id, name, description, status, created_by_kind, created_by_id, created_at, updated_at, visibility) VALUES (?, ?, ?, '', 'active', 'service', 'load-test', ?, ?, 'org') ON CONFLICT (id) DO UPDATE SET organization_id = excluded.organization_id, name = excluded.name, description = excluded.description, status = excluded.status, created_by_kind = excluded.created_by_kind, created_by_id = excluded.created_by_id, created_at = excluded.created_at, updated_at = excluded.updated_at, visibility = excluded.visibility`,
				workspaceScope.workspaceId,
				workspaceScope.organizationId,
				`Load workspace ${workspaceScope.workspaceId}`,
				now,
				now,
			),
		),
	);
}

/** Makes a seeded workspace private to one person. */
export async function newWorkspaceScope() {
	const workspaceScope = { ...scope, workspaceId: crypto.randomUUID() };
	await seedWorkspaceRows([workspaceScope]);
	return workspaceScope;
}

export async function privateTo(
	workspaceScope: WorkspaceScope,
	userId: string,
) {
	await fixtureSql(
		"UPDATE os_workspaces SET visibility = 'private', owner_user_id = ? WHERE id = ?",
		userId,
		workspaceScope.workspaceId,
	).run();
}

export async function seedOutputs(ws: Stub, outputScope = scope) {
	const now = "2026-11-07T10:00:00.000Z";
	await fixtureSql(
		"INSERT INTO os_workspaces (id, organization_id, name, description, status, created_by_kind, created_by_id, created_at, updated_at, visibility) VALUES (?, ?, 'Fixture workspace', '', 'active', 'user', 'u1', ?, ?, 'org') ON CONFLICT DO NOTHING",
		outputScope.workspaceId,
		outputScope.organizationId,
		now,
		now,
	).run();
	await ws.outputQuery(outputScope, { op: "initialize" });
	const sheet = {
		kind: "sheet",
		columns: ["Challenge", "Owner"],
		rows: [
			["Problem statement", "-"],
			["Battery recycling", "A"],
			["Grid storage", "B"],
			["Cell chemistry", "C"],
			["Supply chain", "D"],
		],
	};
	const doc = {
		kind: "document",
		blocks: [
			{ type: "heading", level: 1, text: "Priorities" },
			{
				type: "list",
				items: ["Battery recycling", "Grid storage", "Cell chemistry"],
			},
		],
	};
	const files = [
		{
			id: "out-sheet",
			revision: "rev-sheet",
			title: "Challenges",
			content: sheet,
		},
		{ id: "out-doc", revision: "rev-doc", title: "Priorities", content: doc },
	];
	const author = {
		organization_id: outputScope.organizationId,
		created_by_kind: "user",
		created_by_id: "u1",
		created_at: now,
	};
	await insertRows(ws, {
		table: "os_outputs",
		rows: files.map(({ id, revision, title, content }) => ({
			...author,
			id,
			kind: content.kind,
			title,
			status: "active",
			workspace_id: outputScope.workspaceId,
			current_revision_id: revision,
			updated_at: now,
		})),
	});
	await insertRows(ws, {
		table: "os_output_revisions",
		rows: await Promise.all(
			files.map(async ({ id, revision, content }) => {
				const body = await storeOutputFixture(outputScope, content);
				return {
					...author,
					id: revision,
					output_id: id,
					revision: 1,
					content: "",
					access_envelope: JSON.stringify({ version: 1, sources: [] }),
					content_sha256: body.contentSha256,
					content_bytes: body.contentBytes,
					body_r2_key: body.bodyR2Key,
				};
			}),
		),
	});
}

export async function seedEditableApp(appScope = scope, appId = "editable") {
	if (appScope.workspaceId !== scope.workspaceId)
		await fixtureSql(
			"INSERT INTO os_workspaces (id, organization_id, name, status, visibility, created_by_kind, created_by_id, created_at, updated_at) VALUES (?, ?, 'Draft test', 'active', 'org', 'user', 'u1', 'now', 'now')",
			appScope.workspaceId,
			appScope.organizationId,
		).run();
	await seedAppStorage();
	await fixtureSql(
		"INSERT INTO os_gadgets (id, organization_id, workspace_id, name, status, created_by_kind, created_by_id, created_at, updated_at) VALUES (?, ?, ?, 'Fixture app', 'active', 'user', 'u1', 'now', 'now')",
		appId,
		appScope.organizationId,
		appScope.workspaceId,
	).run();
	const files = {
		"server.js": "export class App {}",
		"client.js": "export default () => 'Before';",
	};
	const db = coreSql.db;
	const initial = await createOsGadgetRevision(db, {
		id: appId === "editable" ? "app-before" : crypto.randomUUID(),
		organizationId: appScope.organizationId,
		gadgetId: appId,
		manifest: JSON.stringify({
			entry: "tedix:runtime/v1",
			capabilities: [],
			config: { version: 1 },
		}),
		createdByKind: "user",
		createdById: "u1",
		expectedRevision: 0,
		code: { files: JSON.stringify(files), codeLength: 1 },
	});
	expect(initial.ok).toBe(true);
	return { db, files };
}
