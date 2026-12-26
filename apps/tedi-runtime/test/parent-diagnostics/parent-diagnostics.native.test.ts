import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { expect, it } from "vite-plus/test";
import { ConversationFacet } from "../../src/conversation-facet";
import { handleWithholdBilling } from "../../src/request-withhold-billing";
import { handleBillingReadCounts } from "../../src/billing-read-counts";
import { durableCodemodeRuntimeName } from "../../src/durable-codemode-runtime-name";
import type { CodemodeRuntime, DiagnosticParent } from "./worker";
function namespace() {
	return (
		env as unknown as { TEDI_AGENT: DurableObjectNamespace<DiagnosticParent> }
	).TEDI_AGENT;
}
const tables = [
	"cf_agents_session_messages",
	"cf_agents_session_message_chunks",
	"cf_agents_session_compactions",
	"cf_agents_session_config",
	"cf_agents_session_attachment_meta",
	"cf_agents_session_attachment_chunks",
	"cf_agents_session_attachment_refs",
	"assistant_messages",
	"assistant_compactions",
	"assistant_sessions",
	"assistant_fts",
];
function snapshot(ctx: DurableObjectState) {
	return {
		sql: tables.map((table) => ({
			table,
			rows: ctx.storage.sql
				.exec(`SELECT * FROM ${table} ORDER BY 1,2`)
				.toArray(),
		})),
		kv: ctx.storage.kv.get("fixture:private-history"),
		marker: ctx.storage.kv.get("cf_agents:sessions_schema_version"),
	};
}
it("actual parent SDK startup and diagnostics create no Sessions schema or migration marker", async () => {
	const stub = await getAgentByName(namespace(), crypto.randomUUID());
	const diag = await stub.diagnostic();
	expect(diag).toMatchObject({
		ok: true,
		privateHistoryReads: 0,
		queue: { depth: 0 },
		schedules: { count: 0 },
		state: { recentTurns: 0 },
		artifacts: null,
	});
	expect(diag).not.toHaveProperty("compaction");
	await runInDurableObject(stub, (_instance, ctx) => {
		expect(ctx.storage.kv.get("fixture:started")).toBe(true);
		expect(
			ctx.storage.sql
				.exec(
					"SELECT name FROM sqlite_master WHERE name LIKE 'cf_agents_session_%' OR name LIKE 'cf_agents_attachment_%'",
				)
				.toArray(),
		).toEqual([]);
		expect(
			ctx.storage.kv.get("cf_agents:sessions_schema_version"),
		).toBeUndefined();
	});
});
it("preserves original private history/chunks/compactions and assistant tables across native eviction", async () => {
	const name = crypto.randomUUID();
	let stub = await getAgentByName(namespace(), name);
	await stub.diagnostic();
	const before = await runInDurableObject(stub, (_instance, ctx) => {
		// Actual pinned Sessions WITHOUT ROWID layouts, including native private bytes.
		const ddl = [
			"CREATE TABLE cf_agents_session_messages(session_id TEXT NOT NULL,id TEXT NOT NULL,seq INTEGER NOT NULL,parent_id TEXT,type TEXT NOT NULL DEFAULT 'message',role TEXT NOT NULL,content TEXT NOT NULL,content_chunks INTEGER NOT NULL DEFAULT 0,token_estimate INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,content_hash TEXT,PRIMARY KEY(session_id,id)) WITHOUT ROWID",
			"CREATE TABLE cf_agents_session_message_chunks(session_id TEXT NOT NULL,id TEXT NOT NULL,idx INTEGER NOT NULL,content TEXT NOT NULL,PRIMARY KEY(session_id,id,idx)) WITHOUT ROWID",
			"CREATE TABLE cf_agents_session_compactions(session_id TEXT NOT NULL,id TEXT NOT NULL,seq INTEGER NOT NULL,summary TEXT NOT NULL,from_message_id TEXT NOT NULL,to_message_id TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(session_id,id)) WITHOUT ROWID",
			"CREATE TABLE cf_agents_session_config(session_id TEXT NOT NULL,key TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(session_id,key)) WITHOUT ROWID",
			"CREATE TABLE cf_agents_session_attachment_meta(hash TEXT PRIMARY KEY,bytes INTEGER NOT NULL,media_type TEXT NOT NULL,chunks INTEGER NOT NULL) WITHOUT ROWID",
			"CREATE TABLE cf_agents_session_attachment_chunks(hash TEXT NOT NULL,idx INTEGER NOT NULL,data BLOB NOT NULL,PRIMARY KEY(hash,idx)) WITHOUT ROWID",
			"CREATE TABLE cf_agents_session_attachment_refs(session_id TEXT NOT NULL,message_id TEXT NOT NULL,hash TEXT NOT NULL,PRIMARY KEY(session_id,message_id,hash)) WITHOUT ROWID",
			"CREATE TABLE assistant_messages(session_id TEXT,id TEXT PRIMARY KEY,parent_id TEXT,role TEXT,content TEXT,created_at TEXT)",
			"CREATE TABLE assistant_compactions(session_id TEXT,id TEXT PRIMARY KEY,summary TEXT,from_message_id TEXT,to_message_id TEXT,created_at TEXT)",
			"CREATE TABLE assistant_sessions(id TEXT PRIMARY KEY,content TEXT)",
			"CREATE TABLE assistant_fts(id TEXT PRIMARY KEY,content TEXT)",
		];
		for (const sql of ddl) ctx.storage.sql.exec(sql);
		for (const sql of [
			"INSERT INTO cf_agents_session_messages VALUES ('','message',1,NULL,'message','user','private message',1,8,1,NULL)",
			"INSERT INTO cf_agents_session_message_chunks VALUES ('','message',1,'private chunk')",
			"INSERT INTO cf_agents_session_compactions VALUES ('','compact',2,'private summary','message','message',2)",
			"INSERT INTO cf_agents_session_config VALUES ('','private','original')",
			"INSERT INTO cf_agents_session_attachment_meta VALUES ('hash',4,'image/png',1)",
			"INSERT INTO cf_agents_session_attachment_refs VALUES ('','message','hash')",
			"INSERT INTO assistant_messages VALUES ('','legacy',NULL,'user','private legacy','2026-10-04')",
			"INSERT INTO assistant_compactions VALUES ('','legacy-compact','legacy summary','legacy','legacy','2026-10-04')",
			"INSERT INTO assistant_sessions VALUES ('legacy','private session')",
			"INSERT INTO assistant_fts VALUES ('legacy','private search')",
		])
			ctx.storage.sql.exec(sql);
		ctx.storage.sql.exec(
			"INSERT INTO cf_agents_session_attachment_chunks VALUES ('hash',0,?)",
			new Uint8Array([0, 255, 1, 128]).buffer,
		);

		ctx.storage.kv.put("fixture:private-history", {
			private: "original",
			bytes: new Uint8Array([255, 0]),
		});
		return snapshot(ctx);
	});
	expect(await stub.proveReadGuard()).toBe(true);
	expect(await stub.diagnostic()).not.toHaveProperty("compaction");
	await abortAllDurableObjects();
	stub = await getAgentByName(namespace(), name);
	expect(await stub.diagnostic()).toMatchObject({
		ok: true,
		privateHistoryReads: 0,
		queue: { depth: 0 },
		state: { recentTurns: 0 },
	});
	expect(
		await runInDurableObject(stub, (_instance, ctx) => snapshot(ctx)),
	).toEqual(before);
});

it("withholds a retired agent's saved answers, and leaves a reused object alone", async () => {
	const agentName = crypto.randomUUID();
	const ns = namespace();
	const stub = ns.get(ns.idFromName(agentName));
	const entry = "memory:daily:entry:1";
	await runInDurableObject(stub, async (instance, ctx) => {
		instance.setState({ ...instance.state, tediId: "retired", slug: "old" });
		ctx.storage.kv.put(entry, { content: "You used 4177 credits this week" });
		await instance.subAgent(ConversationFacet, "chat");
	});
	await abortAllDurableObjects();
	const withhold = async (tediId: string) => {
		const response = await handleWithholdBilling(
			new Request("https://fixture/__internal/withhold-billing-figures", {
				method: "POST",
				headers: {
					"X-Service-Binding": "true",
					"X-Tedix-Admin-Token": "parent-diagnostics-token",
				},
				body: JSON.stringify({
					agentName,
					tediId,
					conversationId: "old:chat",
					since: "2026-10-01T00:00:00.000Z",
					figuresSince: "2026-10-01T00:00:00.000Z",
					replies: [
						{ text: "You used 4177 credits this week", day: "2026-10-01" },
					],
				}),
			}),
			env as unknown as Cloudflare.Env,
		);
		expect(response.status).toBe(200);
		return response.json();
	};
	const saved = () =>
		runInDurableObject(ns.get(ns.idFromName(agentName)), (_instance, ctx) =>
			JSON.stringify(ctx.storage.kv.get(entry)),
		);

	expect(await withhold("someone-else")).toMatchObject({ reusedObjects: 1 });
	expect(await saved()).toContain("4177");
	expect(await withhold("retired")).toMatchObject({
		parentRecords: 1,
		reusedObjects: 0,
	});
	expect(await saved()).not.toContain("4177");
});

async function codeRuns(ctx: DurableObjectState) {
	const { facets, exports } = ctx as unknown as {
		exports: { CodemodeRuntime: unknown };
		facets: {
			get(name: string, start: () => { class: unknown }): CodemodeRuntime;
		};
	};
	const name = await durableCodemodeRuntimeName("computer-pc:scratch");
	return facets.get(`codemode:${name}`, () => ({
		class: exports.CodemodeRuntime,
	}));
}

it("withholds and counts billing answers in an agent's own store, its code runs and one chat", async () => {
	const agentName = crypto.randomUUID();
	const ns = namespace();
	const id = ns.idFromName(agentName);
	const answer = "get_org_usage returned 4177 credits";
	await runInDurableObject(ns.get(id), async (instance, ctx) => {
		instance.setState({ ...instance.state, slug: "old" });
		ctx.storage.kv.put("memory:daily:entry:1", { content: answer });
		ctx.storage.kv.put("durable-code:registered-workspace:pc:scratch", {});
		await (await codeRuns(ctx)).saveOldRuns();
		// The agent stub's type leaves out the chat's own state.
		const chat = (await instance.subAgent(
			ConversationFacet,
			"chat",
		)) as unknown as {
			state: Promise<object>;
			setState(state: object): Promise<void>;
		};
		await chat.setState({ ...(await chat.state), note: answer });
	});
	await abortAllDurableObjects();
	const count = async (body: object) => {
		const response = await handleBillingReadCounts(
			new Request("https://fixture/__internal/billing-read-counts", {
				method: "POST",
				headers: {
					"X-Service-Binding": "true",
					"X-Tedix-Admin-Token": "parent-diagnostics-token",
				},
				body: JSON.stringify(body),
			}),
			env as unknown as Cloudflare.Env,
		);
		expect(response.status).toBe(200);
		return response.json();
	};
	expect(
		await count({
			store: "agents",
			objects: [id.toString()],
			names: [agentName],
		}),
	).toEqual({
		ok: true,
		stores: [
			{
				counts: [
					{
						table: "agent: key-value records",
						rows: 1,
						withFigure: 1,
						quoting: 1,
					},
					{
						table: "code runs: cm_executions",
						rows: 1,
						withFigure: 0,
						quoting: 0,
					},
					{
						table: "code runs: cm_log",
						rows: 2,
						withFigure: 0,
						quoting: 0,
					},
				],
			},
		],
	});
	const saved = await runInDurableObject(ns.get(id), async (_instance, ctx) =>
		(await codeRuns(ctx)).saved(),
	);
	expect(JSON.stringify([saved.runs[1], saved.calls])).not.toContain("4177");
	expect(saved.runs[0]).toMatchObject({ result: '{"items":4177}' });
	expect(saved.calls[0]!.result).toContain("due in 3 days");
	expect(saved.originals).toHaveLength(3);
	expect(
		saved.originals.every(({ record }) => String(record).includes("4177")),
	).toBe(true);
	expect(
		await count({
			store: "chats",
			objects: [
				{ agentName, conversationId: "old:chat" },
				{ agentName, conversationId: "old:gone" },
			],
		}),
	).toMatchObject({
		stores: [{ counts: [{ rows: 1, quoting: 1 }] }, { counts: [] }],
	});
});
