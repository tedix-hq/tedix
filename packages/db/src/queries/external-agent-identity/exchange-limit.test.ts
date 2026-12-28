import { describe, expect, it, onTestFinished } from "vite-plus/test";
import {
	createIsolatedDatabase,
	createPostgresSessionStore,
	migratedTemplate,
	testPostgresUrl,
} from "../../test/test-postgres";
import { externalAgentExchangeLimits } from "../../schema-pg/tables/external-agents";
import {
	EXTERNAL_AGENT_EXCHANGES_PER_MINUTE as LIMIT,
	consumeExternalAgentExchangeBudget,
	reserveExternalAgentExchangeBudget,
} from "./sessions";

async function fixture() {
	const server = testPostgresUrl();
	const database = await createIsolatedDatabase(
		server,
		await migratedTemplate(server),
	);
	onTestFinished(database.drop);
	const connect = async () => {
		const session = await createPostgresSessionStore(database.url);
		onTestFinished(session.close);
		return session;
	};
	const { db, engine } = await connect();
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES
			('fixture-org','Fixture','fixture'),('other-org','Other','other');
		INSERT INTO external_agent_principals
			(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
		VALUES
			('fixture-agent','fixture-org','fixture','Fixture','workload','ci','user','owner'),
			('other-agent','fixture-org','other','Other','workload','ci-2','user','owner');
		CREATE TABLE exchange_limit_writes (n integer NOT NULL);
		CREATE FUNCTION count_exchange_limit_write() RETURNS trigger LANGUAGE plpgsql AS
			$$ BEGIN INSERT INTO exchange_limit_writes VALUES (1); RETURN NULL; END $$;
		CREATE TRIGGER count_exchange_limit_write AFTER INSERT OR UPDATE ON external_agent_exchange_limits
			FOR EACH ROW EXECUTE FUNCTION count_exchange_limit_write();
	`);
	const writes = async () =>
		Number(
			(
				await engine.query<{ n: string }>(
					"SELECT count(*) AS n FROM exchange_limit_writes",
				)
			).rows[0]?.n,
		);
	return { db, engine, writes, connect };
}
const params = {
	organizationId: "fixture-org",
	principalId: "fixture-agent",
	nowMs: Date.parse("2030-01-01T00:00:10Z"),
};
/** Leaves `left` requests of this minute's budget unspent. */
async function leaveUnspent(
	db: Awaited<ReturnType<typeof fixture>>["db"],
	left = 1,
) {
	await db.insert(externalAgentExchangeLimits).values({
		organizationId: params.organizationId,
		principalId: params.principalId,
		windowStart: Math.floor(params.nowMs / 60_000),
		requestCount: LIMIT - left,
	});
}
describe("durable per-principal exchange budget", () => {
	it("reserves each minute once and deducts requests admitted by old workers", async () => {
		const { db, writes } = await fixture();
		const reservation = {
			organizationId: params.organizationId,
			principalId: params.principalId,
			windowStart: Math.floor(params.nowMs / 60_000),
		};
		expect(await consumeExternalAgentExchangeBudget(db, params)).toBe(true);
		const initial = await writes();
		const grants = await Promise.all(
			Array.from({ length: 10 }, () =>
				reserveExternalAgentExchangeBudget(db, reservation),
			),
		);
		expect(grants.filter(Boolean)).toEqual([LIMIT - 1]);
		expect((await writes()) - initial).toBe(1);
		expect(await consumeExternalAgentExchangeBudget(db, params)).toBe(false);
		expect(
			await reserveExternalAgentExchangeBudget(db, {
				...reservation,
				windowStart: reservation.windowStart + 1,
			}),
		).toBe(LIMIT);
		expect(await reserveExternalAgentExchangeBudget(db, reservation)).toBe(0);
		expect((await writes()) - initial).toBe(2);
	});

	it("permits the whole budget and rejects the next request across client instances", async () => {
		const { db, engine, connect } = await fixture();
		await leaveUnspent(db);
		expect(await consumeExternalAgentExchangeBudget(db, params)).toBe(true);
		const { db: freshClient } = await connect();
		expect(await consumeExternalAgentExchangeBudget(freshClient, params)).toBe(
			false,
		);
		expect(
			(
				await engine.query(
					"SELECT request_count FROM external_agent_exchange_limits",
				)
			).rows,
		).toEqual([{ request_count: LIMIT }]);
	});
	it("does not oversubscribe under concurrent requests", async () => {
		const { db, connect } = await fixture();
		const { db: second } = await connect();
		await leaveUnspent(db, 30);
		const admitted = await Promise.all(
			Array.from({ length: 61 }, (_, i) =>
				consumeExternalAgentExchangeBudget(i % 2 ? second : db, params),
			),
		);
		expect(admitted.filter(Boolean)).toHaveLength(30);
		expect(admitted.filter((x) => !x)).toHaveLength(31);
	});
	it("isolates principals and organizations, rolls over at the minute boundary, and rejects older buckets", async () => {
		const { db, engine } = await fixture();
		// Principal ids are globally unique, so the same id in another
		// organization needs the foreign key out of the way to prove the bucket
		// is keyed by organization as well.
		await engine.exec(
			'ALTER TABLE external_agent_exchange_limits DROP CONSTRAINT "external_agent_exchange_limits_organization_id_principal_id_external_agent_principals_organization_id_id_fk"',
		);
		await leaveUnspent(db);
		await consumeExternalAgentExchangeBudget(db, params);
		expect(
			await consumeExternalAgentExchangeBudget(db, {
				...params,
				principalId: "other-agent",
			}),
		).toBe(true);
		expect(
			await consumeExternalAgentExchangeBudget(db, {
				...params,
				organizationId: "other-org",
			}),
		).toBe(true);
		expect(
			await consumeExternalAgentExchangeBudget(db, {
				...params,
				nowMs: Date.parse("2030-01-01T00:00:59.999Z"),
			}),
		).toBe(false);
		expect(
			await consumeExternalAgentExchangeBudget(db, {
				...params,
				nowMs: Date.parse("2030-01-01T00:01:00.000Z"),
			}),
		).toBe(true);
		expect(await consumeExternalAgentExchangeBudget(db, params)).toBe(false);
		expect(
			(
				await engine.query(
					"SELECT count(*)::int AS total FROM external_agent_exchange_limits",
				)
			).rows,
		).toEqual([{ total: 3 }]);
	});
});
