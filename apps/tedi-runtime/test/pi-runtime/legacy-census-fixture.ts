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

/** A parent holding harness rows plus Pi facets. */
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
	async seed(input: { facets: FacetSeed[] }): Promise<void> {
		const sql = this.ctx.storage.sql;
		sql.exec(
			"CREATE TABLE session_entries(id TEXT PRIMARY KEY, session_key TEXT, type TEXT, role TEXT, content TEXT, ts INTEGER)",
		);
		sql.exec(
			"CREATE TABLE cf_agents_sub_agents(class TEXT, name TEXT, created_at INTEGER)",
		);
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
