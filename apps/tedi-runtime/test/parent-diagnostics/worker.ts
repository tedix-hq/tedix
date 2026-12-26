import { TedixCodemodeRuntime } from "../../src/durable-codemode-runtime";
import { DurableObject } from "cloudflare:workers";
import { AgentTediDO } from "../../src/do";
/** Actual parent constructor and SDK lifecycle; product identity, provider and maintenance startup are excluded. */
function observeSql(
	ctx: DurableObjectState,
	trace: { reads: number; guarded: boolean },
): void {
	const sql = ctx.storage.sql;
	const exec = sql.exec.bind(sql);
	Object.defineProperty(sql, "exec", {
		configurable: true,
		value: (query: string, ...bindings: SqlStorageValue[]) => {
			if (
				trace.guarded &&
				/(?:FROM|JOIN)\s+(?:cf_agents_session_|assistant_)/i.test(query)
			) {
				trace.reads++;
				throw new Error(
					"Private history hydration forbidden in diagnostic fixture",
				);
			}
			return exec(query, ...bindings);
		},
	});
}
export class DiagnosticParent extends AgentTediDO {
	private readonly historyTrace: { reads: number; guarded: boolean };
	constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
		const trace = { reads: 0, guarded: true };
		observeSql(ctx, trace);
		super(ctx, env);
		this.historyTrace = trace;
		Object.defineProperty(this, "ensureIdentity", { value: async () => {} });
	}
	override async onStart() {
		this.ctx.storage.kv.put("fixture:started", true);
	}
	async proveReadGuard(): Promise<boolean> {
		this.historyTrace.guarded = true;
		try {
			this.ctx.storage.sql.exec("SELECT * FROM cf_agents_session_messages");
			return false;
		} catch {
			return this.historyTrace.reads === 1;
		} finally {
			this.historyTrace.guarded = false;
			this.historyTrace.reads = 0;
		}
	}

	async diagnostic() {
		this.historyTrace.reads = 0;
		this.historyTrace.guarded = true;
		const response = (
			await this.onRequest(
				new Request("https://fixture/__admin/agent-diag", {
					headers: { "X-Tedix-Admin-Token": "parent-diagnostics-token" },
				}),
			)
		).json();
		const body = await response;
		if (!body || typeof body !== "object" || Array.isArray(body))
			throw new Error("Invalid diagnostic response");
		this.historyTrace.guarded = false;
		return { ...body, privateHistoryReads: this.historyTrace.reads };
	}
}
export { ConversationFacet } from "../../src/conversation-facet";
/** Holds code runs saved before their billing answers were withheld. */
export class CodemodeRuntime extends TedixCodemodeRuntime {
	saveOldRuns() {
		const { sql, kv } = this.ctx.storage;
		sql.exec(`INSERT INTO cm_executions (id, code, status, result, logs, created_at, updated_at) VALUES
			('read', 'return tools.billing.get_org_usage({})', 'completed', '{"credits":4177}', '["4177"]', 1, 1),
			('other', 'return tools.work.list({})', 'completed', '{"items":4177}', NULL, 1, 1)`);
		sql.exec(`INSERT INTO cm_log (execution_id, seq, connector, method, result, state) VALUES
			('read', 0, 'billing', 'get_org_usage', '{"credits":4177}', 'done'),
			('other', 0, 'work', 'get', '{"text":"get_org_usage returned 4177 credits, due in 3 days"}', 'done')`);
		kv.delete("billing-figures-withheld:code-runs:v1");
	}
	saved() {
		const { sql } = this.ctx.storage;
		return {
			runs: sql
				.exec("SELECT id, result, logs FROM cm_executions ORDER BY id")
				.toArray(),
			calls: sql
				.exec("SELECT result FROM cm_log ORDER BY execution_id")
				.toArray(),
			originals: sql
				.exec("SELECT source, record FROM withheld_records")
				.toArray(),
		};
	}
}

export class DiagnosticProbe extends DurableObject {}
export default {
	fetch() {
		return new Response("parent diagnostic fixture");
	},
};
