import { DurableObject } from "cloudflare:workers";
import { censusLegacyObject } from "../../src/legacy-census";

export interface FacetSeed {
	className: "ConversationFacet" | "JudgeSessionFacet";
	name: string;
	legacyRows: boolean;
	marker: boolean;
	sessionKey: string;
	turnCount: number;
}

function snapshot(storage: DurableObjectStorage) {
	const tables = storage.sql
		.exec<{ name: string }>(
			"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name NOT LIKE 'sqlite%' ORDER BY name",
		)
		.toArray()
		.map((row) => row.name);
	return JSON.stringify({
		tables: tables.map((name) => [
			name,
			storage.sql.exec(`SELECT * FROM ${name}`).toArray(),
		]),
		kv: [...storage.kv.list()],
	});
}

/** Writes the Think-era rows a Pi facet can still hold; stands in for its runtime class. */
export class LegacyCensusSeedFacet extends DurableObject<Cloudflare.Env> {
	seed(input: FacetSeed): void {
		const sql = this.ctx.storage.sql;
		sql.exec(
			"CREATE TABLE cf_agents_session_messages(session_id TEXT, id TEXT, content TEXT)",
		);
		if (input.legacyRows)
			sql.exec(
				"INSERT INTO cf_agents_session_messages VALUES ('s', 'm1', 'PRIVATE')",
			);
		if (input.marker) this.ctx.storage.kv.put("pi:legacy-imported:v1", true);
		sql.exec("CREATE TABLE cf_agents_state(id TEXT PRIMARY KEY, state TEXT)");
		sql.exec(
			"INSERT INTO cf_agents_state VALUES ('cf_state_row_id', ?)",
			JSON.stringify({
				sessionKey: input.sessionKey,
				turnCount: input.turnCount,
			}),
		);
	}
	snapshot(): string {
		return snapshot(this.ctx.storage);
	}
}

/** A parent holding legacy schedule, maintenance and harness rows plus Pi facets. */
export class LegacyCensusParentFixture extends DurableObject<Cloudflare.Env> {
	private seedFacet(key: string) {
		return this.ctx.facets.get(key, () => ({
			class: (this.ctx.exports as unknown as Record<string, DurableObjectClass>)
				.LegacyCensusSeedFacet!,
		})) as unknown as {
			seed(input: FacetSeed): Promise<void>;
			snapshot(): Promise<string>;
		};
	}
	async seed(input: { legacy: boolean; facets: FacetSeed[] }): Promise<void> {
		const sql = this.ctx.storage.sql;
		sql.exec(
			"CREATE TABLE cf_think_scheduled_tasks(task_id TEXT, schedule_id TEXT, next_run_at INTEGER)",
		);
		sql.exec(
			"CREATE TABLE cf_agents_jobs(id TEXT PRIMARY KEY, capability TEXT, fn TEXT, time INTEGER, payload TEXT)",
		);
		sql.exec(
			"CREATE TABLE session_entries(id TEXT PRIMARY KEY, session_key TEXT, type TEXT, role TEXT, content TEXT, ts INTEGER)",
		);
		sql.exec(
			"CREATE TABLE cf_agents_sub_agents(class TEXT, name TEXT, created_at INTEGER)",
		);
		sql.exec(
			"INSERT INTO cf_agents_jobs VALUES ('native', 'scheduler', 'onParentMaintenance', 1, '{}')",
		);
		this.ctx.storage.kv.put("tedix:pi:maintenance:v1:isolate-corpus-audit", {
			nextRunAt: 100,
			legacyScheduleIds: input.legacy ? ["old"] : [],
			legacyCancelled: !input.legacy,
		});
		if (input.legacy) {
			sql.exec(
				"INSERT INTO cf_think_scheduled_tasks VALUES ('isolate-corpus-audit', 'old', 100)",
			);
			sql.exec(
				"INSERT INTO cf_agents_jobs VALUES ('old', 'scheduler', '_runDeclaredScheduledTask', 1, '{}')",
			);
			sql.exec(
				"INSERT INTO cf_agents_jobs VALUES ('cf-agents:facet-lifecycle:example', 'dynamic-agents', 'facet-lifecycle-alarm', 1, '{}')",
			);
		}
		for (const facet of input.facets) {
			sql.exec(
				"INSERT INTO session_entries VALUES (?, ?, 'message', 'user', 'PRIVATE', 1)",
				`entry-${facet.name}`,
				facet.sessionKey,
			);
			sql.exec(
				"INSERT INTO cf_agents_sub_agents VALUES (?, ?, 1)",
				facet.className,
				facet.name,
			);
			const key = `${facet.className}\0${facet.name}`;
			await this.seedFacet(key).seed(facet);
			this.ctx.facets.abort(key, new Error("seeded"));
		}
	}
	census() {
		return censusLegacyObject(this.ctx, "agent", false);
	}
	/** Parent and facet storage, read through the seed class after the census. */
	async snapshots(facets: FacetSeed[]): Promise<string[]> {
		const out = [snapshot(this.ctx.storage)];
		for (const facet of facets) {
			const key = `${facet.className}\0${facet.name}`;
			out.push(await this.seedFacet(key).snapshot());
			this.ctx.facets.abort(key, new Error("snapshot read"));
		}
		return out;
	}
}
