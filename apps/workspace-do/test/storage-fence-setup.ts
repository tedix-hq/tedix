import { organizationMembers } from "@tedix/db/schema/organization-members";
import {
	osWorkspaceCollaborators,
	osWorkspaceAccessEdges,
	osWorkspaceShareLinks,
} from "@tedix/db/schema/os-collaborators";
import { runInDurableObject, env, reset } from "cloudflare:test";
import { getTableColumns, getTableName } from "drizzle-orm";
import { getTableConfig, type SQLiteTable } from "drizzle-orm/sqlite-core";
import { beforeEach, expect, vi } from "vite-plus/test";
import {
	osGadgets,
	osGadgetRevisions,
	osGadgetCode,
	osGadgetCodeBlobs,
} from "@tedix/db/schema/os-gadgets";
import {
	osWorkspaceProjects,
	osWorkspaceResources,
	osWorkspaceSummaries,
	osWorkspaces,
} from "@tedix/db/schema/os-workspaces";
import { osCollaborationProposals } from "@tedix/db/schema/os-collaboration-proposals";
import type { WorkspaceMachineResult } from "@tedix/api-contract/schemas/workspace-machine";
import { type ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import { tedis } from "@tedix/db/schema/tedis";
import { organizations } from "@tedix/db/schema/organizations";
import {
	workspaceFeedLedger,
	workspaceFeedCursors,
	workspaceActivity,
	workspaceOutputIndex,
} from "@tedix/db/schema/workspace-feed";
import { projects } from "@tedix/db/schema/projects";
import { osShareLinks, osReviewBatches } from "@tedix/db/schema/os-shares";
import { kernelRuntimeRuns } from "@tedix/db/schema/kernel-runtime-runs";
import {
	workInteractions,
	workInteractionResponses,
} from "@tedix/db/schema/work-interactions";
import { dispatcherHealthReports } from "@tedix/db/schema/dispatcher-health";
import {
	workApprovalDecisions,
	workApprovalProposals,
} from "@tedix/db/schema/work-approvals";
import {
	workAdmissions,
	workBudgetEnvelopes,
	workResourceRequirements,
} from "@tedix/db/schema/work-factory";
import { workCaseItems } from "@tedix/db/schema/work-cases";
import { tediApprovalRequests } from "@tedix/db/schema/approvals";
import {
	osApprovalPolicyRevisions,
	osApprovalRules,
} from "@tedix/db/schema/os-approval-rules";
import { workAttempts } from "@tedix/db/schema/work-attempts";
import { workEvents } from "@tedix/db/schema/work-events";
import { workEvidence } from "@tedix/db/schema/work-evidence";
import {
	workItemComments,
	workItems,
	workItemRelations,
	WORK_ITEM_TITLE_SEARCH_DDL,
} from "@tedix/db/schema/work-items";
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
import {
	organizationStorageDeletions,
	organizationStorageWrites,
} from "@tedix/db/schema/deletion-inventory";
import { tableDdl } from "@tedix/db/test/schema-ddl";
import { memoryPolicyRevisions } from "@tedix/db/schema/memory-policy";

beforeEach(async () => {
	// Worker Vitest isolates each file; scenarios in a file reuse fixture IDs.
	await reset();
	const statements = [
		organizationStorageDeletions,
		organizationStorageWrites,
	].flatMap((table) => tableDdl(table));
	await env.DB.batch(
		statements.map((statement) =>
			env.DB.prepare(
				statement
					.replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS ")
					.replace("CREATE INDEX ", "CREATE INDEX IF NOT EXISTS "),
			),
		),
	);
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

export function seedWorkspaceApprovalPreference(ws: Stub, mode: ApprovalMode) {
	return runInDurableObject(ws, (_instance, state) => {
		state.storage.kv.put("approval-mode:u1", mode);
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

function sendFromNotes(ws: Stub, scope: WorkspaceScope, text: string) {
	return sendUserTurn(ws, scope, text, { fromAppId: "notes" });
}

export function fixtureSql(query: string, ...parameters: unknown[]) {
	return testEnv.DB.prepare(query).bind(...parameters);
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

export async function runFinishedTurn(
	ws: Stub,
	scope: WorkspaceScope,
	text: string,
	steps: ScriptStep[],
	options?: Parameters<typeof sendUserTurn>[3],
) {
	await ws.scriptModel(scope, steps);
	const started = await sendUserTurn(ws, scope, text, options);
	await expectFinished(ws, scope, started.turnId);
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
	return runFinishedTurn(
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
			runFinishedTurn(ws, scope, text, steps, options),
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
	tool: "open_workspace" | "push_branch" | "run_command",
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

export async function seedAppStorage() {
	await testEnv.DB.batch([
		...[osGadgetRevisions, osGadgetCode, osGadgetCodeBlobs].map((table) =>
			testEnv.DB.prepare(ddl(table)),
		),
		testEnv.DB.prepare(
			"CREATE UNIQUE INDEX IF NOT EXISTS test_app_blob_key ON os_gadget_code_blobs (organization_id, sha256)",
		),
	]);
}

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

/** CREATE TABLE from the Drizzle definition, so inserts can use every column. */
export function ddl(table: SQLiteTable): string {
	const columns = Object.values(getTableColumns(table)).map((column) => {
		const parts = [`"${column.name}"`, column.getSQLType()];
		if (column.primary) parts.push("PRIMARY KEY");
		else if (column.notNull && !column.hasDefault) parts.push("NOT NULL");
		return parts.join(" ");
	});
	for (const key of getTableConfig(table).primaryKeys)
		columns.push(
			`PRIMARY KEY (${key.columns.map((c) => `"${c.name}"`).join(", ")})`,
		);
	return `CREATE TABLE IF NOT EXISTS "${getTableName(table)}" (${columns.join(", ")})`;
}

export async function seedCore() {
	const now = "2026-11-07T10:00:00.000Z";
	const tables = [
		organizations,
		organizationMembers,
		osWorkspaceCollaborators,
		osWorkspaceAccessEdges,
		osWorkspaceShareLinks,
		osWorkspaces,
		workspaceFeedLedger,
		workspaceFeedCursors,
		workspaceActivity,
		workspaceOutputIndex,
		osWorkspaceProjects,
		osWorkspaceResources,
		osWorkspaceSummaries,
		osGadgets,
		tedis,
		projects,
		workItems,
		workAttempts,
		workInteractions,
		workInteractionResponses,
		workItemRelations,
		workEvents,
		dispatcherHealthReports,
		workApprovalDecisions,
		workApprovalProposals,
		workAdmissions,
		workBudgetEnvelopes,
		workResourceRequirements,
		workCaseItems,
		tediApprovalRequests,
		osApprovalPolicyRevisions,
		osApprovalRules,
		osShareLinks,
		osReviewBatches,
		osCollaborationProposals,
		kernelRuntimeRuns,
		workEvidence,
		workItemComments,
		memoryPolicyRevisions,
	];
	await testEnv.DB.batch([
		...tables.map((table) => testEnv.DB.prepare(ddl(table))),
		// No activation row: read identity and policy directly from the fixture DB.
		testEnv.DB.prepare(
			"CREATE TABLE IF NOT EXISTS auth_context_cache_state (id INTEGER PRIMARY KEY, version TEXT NOT NULL)",
		),
		// A Work title search reads its candidates from the trigram index.
		...WORK_ITEM_TITLE_SEARCH_DDL.map((statement) =>
			testEnv.DB.prepare(
				statement.replace(
					/^CREATE (VIRTUAL TABLE|TRIGGER)/,
					"CREATE $1 IF NOT EXISTS",
				),
			),
		),
		testEnv.DB.prepare(
			"CREATE UNIQUE INDEX IF NOT EXISTS os_workspace_collaborators_workspace_user_unique ON os_workspace_collaborators(workspace_id, user_id)",
		),
		testEnv.DB.prepare(
			"CREATE UNIQUE INDEX IF NOT EXISTS os_workspace_access_edges_unique ON os_workspace_access_edges(workspace_id, target_user_id, edge_key)",
		),
		testEnv.DB.prepare(
			"CREATE UNIQUE INDEX IF NOT EXISTS uniq_work_items_org_source_intent ON work_items(org_id, source_intent_id)",
		),
		fixtureSql(
			"INSERT OR REPLACE INTO organization_members (id, organization_id, descope_user_id, email, role, status, kind) VALUES (?, ?, 'u1', 'u1@example.test', 'member', 'active', 'human')",
			`fixture-u1-${scope.organizationId}`,
			scope.organizationId,
		),
		fixtureSql(
			`INSERT OR REPLACE INTO os_workspaces (id, organization_id, name, description, status, created_by_kind, created_by_id, created_at, updated_at, visibility) VALUES (?, ?, ?, ?, 'active', 'user', 'u1', ?, ?, 'org')`,
			scope.workspaceId,
			scope.organizationId,
			"Programme workspace",
			"Challenge tracking",
			now,
			now,
		),
		fixtureSql(
			`INSERT OR REPLACE INTO os_workspace_projects (id, organization_id, workspace_id, project_id, status, created_by_kind, created_by_id, created_at) VALUES ('wp1', ?, ?, 'proj1', 'active', 'user', 'u1', ?)`,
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
				`INSERT OR REPLACE INTO work_items (id, org_id, project_id, title, disposition, work_kind, created_at, updated_at) VALUES (?, ?, 'proj1', ?, ?, 'coding', ?, ?)`,
				id,
				scope.organizationId,
				title,
				disposition,
				now,
				now,
			),
		),
		fixtureSql(
			`INSERT OR REPLACE INTO projects (id, org_id, key, name, objective_id, created_at, updated_at) VALUES ('proj1', ?, 'PRG', 'Programme', 'obj1', ?, ?)`,
			scope.organizationId,
			now,
			now,
		),
		fixtureSql(
			`INSERT OR REPLACE INTO tedis (id, organization_id, name, slug, scope, isolate_agent_id, created_at, updated_at) VALUES ('tedi1', ?, 'Guest', 'guest', 'organization', 'tedi-object-1', ?, ?)`,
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
	).all<Record<string, string | number | null>>();
	await insertRows(ws, { table: "os_workspace_resources", rows: results });
}

export async function seedWorkspaceRows(scopes: WorkspaceScope[]) {
	const now = "2026-11-07T10:00:00.000Z";
	await testEnv.DB.batch(
		[...new Set(scopes.map((s) => s.organizationId))].map((organizationId) =>
			fixtureSql(
				"INSERT OR REPLACE INTO organization_members (id, organization_id, descope_user_id, email, role, status, kind) VALUES (?, ?, 'u1', 'u1@example.test', 'member', 'active', 'human')",
				`fixture-u1-${organizationId}`,
				organizationId,
			),
		),
	);
	await testEnv.DB.batch(
		scopes.map((workspaceScope, index) =>
			fixtureSql(
				`INSERT OR REPLACE INTO os_workspaces (id, organization_id, name, description, status, created_by_kind, created_by_id, created_at, updated_at, visibility) VALUES (?, ?, ?, '', 'active', 'service', 'load-test', ?, ?, 'org')`,
				workspaceScope.workspaceId,
				workspaceScope.organizationId,
				`Load workspace ${index}`,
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
		"INSERT OR IGNORE INTO os_workspaces (id, organization_id, name, description, status, created_by_kind, created_by_id, created_at, updated_at, visibility) VALUES (?, ?, 'Fixture workspace', '', 'active', 'user', 'u1', ?, ?, 'org')",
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
	const db = createDbQueryClient(testEnv.DB);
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
