import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { createDbSession } from "../../client";
import { createDbQueryClient, type DbQueryClient } from "../../query-client";
import { type NewProviderModelRateVersionRow } from "../../schema/provider-model-rates";
import { registerD1BindingKey } from "../../slow-query";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedPGlite } from "../../test/pglite-facade";
import {
	findProviderModelRates,
	createProviderModelRateLookup,
	listEffectiveProviderModelRates,
	listProviderModelRates,
	publishProviderModelRate,
	getProviderModelRateReceipt,
	resolveVendorModelUsagePrice,
} from "./provider-model-rates";

const optionalExpiryMigration = new URL(
	"../../../drizzle/20261003143639_open-provider-rate-intervals/migration.sql",
	import.meta.url,
);

const removalMigration = new URL(
	"../../../drizzle/20261004092342_remove-provider-rate-expiry/migration.sql",
	import.meta.url,
);

function d1Fixture(migrate = true, onPrepare?: () => void) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = ON");
	sqlite.exec(
		readFileSync(
			new URL(
				"../../../drizzle/20260920063814_governed_provider_model_rates/migration.sql",
				import.meta.url,
			),
			"utf8",
		),
	);
	sqlite.exec(
		readFileSync(
			new URL(
				"../../../drizzle/20260926193742_provider-model-context-rates/migration.sql",
				import.meta.url,
			),
			"utf8",
		),
	);
	if (migrate) {
		sqlite.exec(readFileSync(optionalExpiryMigration, "utf8"));
		sqlite.exec(readFileSync(removalMigration, "utf8"));
	}
	return {
		sqlite,
		db: createDbQueryClient(createD1Facade(sqlite, { onPrepare })),
	};
}

type StoreName = "d1" | "postgres";
interface Store {
	db: DbQueryClient;
	/** Database calls so far: prepared statements on D1, round trips on Postgres. */
	calls: () => number;
	failNextRead: () => void;
	/** A raw write with positional `$n` parameters. */
	write: (query: string, ...params: (string | null)[]) => Promise<unknown>;
	/** Another client over the same database, as a concurrent request holds. */
	sibling: () => DbQueryClient;
	close: () => void | Promise<void>;
}

function openD1(): Store {
	let calls = 0;
	const { sqlite, db } = d1Fixture(true, () => calls++);
	return {
		db,
		calls: () => calls,
		failNextRead: () => {
			vi.spyOn(sqlite, "prepare").mockImplementationOnce(() => {
				throw new Error("temporary read failure");
			});
		},
		write: async (query, ...params) =>
			sqlite.prepare(query.replace(/\$(\d+)/g, "?$1")).run(...params),
		sibling: () => createDbSession(db.$client).db,
		close: () => sqlite.close(),
	};
}

async function openPostgres() {
	let calls = 0;
	const fixture = await createMigratedPGlite({ onBatch: () => calls++ });
	const { engine } = fixture;
	const query = engine.query.bind(engine);
	vi.spyOn(engine, "query").mockImplementation((...args) => {
		calls++;
		return query(...args);
	});
	return {
		db: fixture.db,
		calls: () => calls,
		failNextRead: () => {
			vi.mocked(engine.query).mockRejectedValueOnce(
				new Error("temporary read failure"),
			);
		},
		write: (sql: string, ...params: (string | null)[]) => query(sql, params),
		sibling: () => fixture.db,
		close: fixture.close,
		reset: async () => {
			await engine.exec("TRUNCATE provider_model_rate_versions");
			// An emptied table stands in for a new database, so give it its own
			// 60-second rate snapshot as a new D1 database would have.
			registerD1BindingKey(fixture.db.$client, {});
		},
	} satisfies Store & { reset: () => Promise<void> };
}

function rate(
	overrides: Partial<NewProviderModelRateVersionRow> = {},
): NewProviderModelRateVersionRow {
	return {
		id: crypto.randomUUID(),
		provider: "provider",
		modelId: "native/model",
		deploymentScope: "account/region/deployment",
		inputTokenMin: 0,
		inputTokenMax: null,
		effectiveFrom: "2026-10-01T00:00:00.000Z",

		inputMicrousdPerMillion: 1000000,
		outputMicrousdPerMillion: 2000000,
		cacheReadMicrousdPerMillion: 0,
		cacheWriteMicrousdPerMillion: 1000000,
		currency: "USD",
		evidenceUri: "https://evidence.test/retained",
		evidenceDigest: "a".repeat(64),
		verifiedAt: "2026-09-20T00:00:00.000Z",
		publishedAt: "2026-09-20T01:00:00.000Z",
		publishedBy: "operator",
		changeReason: "reviewed artifact",
		supersedesRateVersionId: null,
		...overrides,
	};
}
const lookup = {
	provider: "provider",
	modelId: "native/model",
	deploymentScope: "account/region/deployment",
	occurredAt: "2026-10-01T00:00:00.000Z",
};

for (const store of ["d1", "postgres"] as const satisfies StoreName[])
	describe(`immutable provider rates on ${store}`, () => {
		let postgres: Awaited<ReturnType<typeof openPostgres>> | undefined;
		let current: Store;
		let db: DbQueryClient;
		const open = () => (store === "d1" ? openD1() : openPostgres());
		beforeAll(async () => {
			if (store === "postgres") postgres = await openPostgres();
		}, 30_000);
		afterAll(async () => {
			vi.restoreAllMocks();
			await postgres?.close();
		});
		beforeEach(async () => {
			if (postgres) await postgres.reset();
			current = postgres ?? openD1();
			db = current.db;
		});
		afterEach(async () => {
			if (vi.isMockFunction(db.select)) vi.mocked(db.select).mockRestore();
			if (!postgres) await current.close();
		});

		it("projects the exact published version even after a same-start correction", async () => {
			const original = rate({ inputTokenMin: 100 });
			const correction = rate({
				inputTokenMin: 100,
				inputMicrousdPerMillion: 3_000_000,
				supersedesRateVersionId: original.id,
			});
			await publishProviderModelRate(db, original);
			await publishProviderModelRate(db, correction);
			expect(await getProviderModelRateReceipt(db, original.id)).toEqual({
				id: original.id,
				provider: original.provider,
				modelId: original.modelId,
				deploymentScope: original.deploymentScope,
				inputTokenMin: 100,
				inputTokenMax: null,
				effectiveFrom: original.effectiveFrom,
				inputMicrousdPerMillion: original.inputMicrousdPerMillion,
				outputMicrousdPerMillion: original.outputMicrousdPerMillion,
				cacheReadMicrousdPerMillion: original.cacheReadMicrousdPerMillion,
				cacheWriteMicrousdPerMillion: original.cacheWriteMicrousdPerMillion,
				currency: "USD",
				evidenceDigest: original.evidenceDigest,
			});
			expect(
				await getProviderModelRateReceipt(db, correction.id),
			).toMatchObject({
				id: correction.id,
				inputMicrousdPerMillion: 3_000_000,
			});
			expect(
				await getProviderModelRateReceipt(db, crypto.randomUUID()),
			).toBeNull();
		});

		it("does not retain a failed table read or share a snapshot with another database", async () => {
			const other = await open();
			try {
				await publishProviderModelRate(db, rate({ id: "first-database" }));
				await publishProviderModelRate(
					other.db,
					rate({ id: "second-database" }),
				);
				current.failNextRead();
				const cached = createProviderModelRateLookup(db);
				await expect(cached(lookup)).rejects.toMatchObject({
					cause: { message: "temporary read failure" },
				});
				expect((await cached(lookup))[0]?.id).toBe("first-database");
				expect(
					(await createProviderModelRateLookup(other.db)(lookup))[0]?.id,
				).toBe("second-database");
			} finally {
				await other.close();
			}
		}, 30_000);

		it("keeps the complete correction history in one snapshot", async () => {
			let previous: string | null = null;
			for (let i = 0; i < 101; i++) {
				const id = `version-${String(i).padStart(3, "0")}`;
				await publishProviderModelRate(
					db,
					rate({
						id,
						supersedesRateVersionId: previous,
						effectiveFrom: new Date(
							Date.parse(lookup.occurredAt) + i * 86_400_000,
						).toISOString(),
					}),
				);
				previous = id;
			}
			const cached = createProviderModelRateLookup(db);
			const select = vi.spyOn(db, "select");
			expect((await cached(lookup))[0]?.id).toBe("version-000");
			expect(select).toHaveBeenCalledTimes(1);
			expect(
				(await cached({ ...lookup, occurredAt: "2027-10-01T00:00:00.000Z" }))[0]
					?.id,
			).toBe("version-100");
			expect(select).toHaveBeenCalledTimes(1);
		});

		it("reuses a snapshot across event times and token tiers, then sees corrections after 60 seconds", async () => {
			const original = await publishProviderModelRate(
				db,
				rate({ id: "original" }),
			);
			const corrected = rate({
				id: "corrected",
				supersedesRateVersionId: "original",
				effectiveFrom: "2026-11-01T00:00:00.000Z",
			});
			await publishProviderModelRate(db, corrected);
			const tier = rate({ id: "tier", modelId: "tiered", inputTokenMin: 100 });
			await publishProviderModelRate(db, tier);
			const cached = createProviderModelRateLookup(db);
			const select = vi.spyOn(db, "select");
			const inputs = [
				lookup,
				{ ...lookup, occurredAt: "2026-11-02T00:00:00.000Z" },
				{ ...lookup, modelId: "tiered", inputTokens: 99 },
				{ ...lookup, modelId: "tiered", inputTokens: 100 },
				{ ...lookup, provider: "other" },
			];
			const cachedRows = await Promise.all(
				inputs.map((input) => cached(input)),
			);
			const calls = current.calls();
			await Promise.all(
				Array.from({ length: 18 }, () =>
					createProviderModelRateLookup(current.sibling())(lookup),
				),
			);
			expect(current.calls()).toBe(calls);
			expect(select).toHaveBeenCalledTimes(1);
			for (const [i, input] of inputs.entries())
				expect(cachedRows[i]).toEqual(await findProviderModelRates(db, input));
			expect(cachedRows[0]).toEqual([original]);
			await publishProviderModelRate(
				db,
				rate({
					id: "new-correction",
					supersedesRateVersionId: "corrected",
					effectiveFrom: corrected.effectiveFrom,
				}),
			);
			expect((await cached(inputs[1]!))[0]?.id).toBe("corrected");
			const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
			try {
				expect(
					(
						await createProviderModelRateLookup(current.sibling())(inputs[1]!)
					)[0]?.id,
				).toBe("new-correction");
			} finally {
				clock.mockRestore();
			}
		});

		it.runIf(store === "postgres")("publishes in one round trip", async () => {
			const calls = current.calls();
			const published = rate();
			expect(await publishProviderModelRate(db, published)).toEqual(published);
			expect(current.calls() - calls).toBe(1);
		});

		it("keeps an open-ended rate active without renewal", async () => {
			const original = rate();
			expect(await publishProviderModelRate(db, original)).toEqual(original);
			expect(
				await findProviderModelRates(db, {
					...lookup,
					occurredAt: "2040-01-01T00:00:00.000Z",
				}),
			).toEqual([original]);
			expect(await publishProviderModelRate(db, rate())).toBeNull();
		});

		it("replaces future prices atomically while retaining earlier event-time prices", async () => {
			const original = rate();
			expect(await publishProviderModelRate(db, original)).toEqual(original);
			const replacement = rate({
				effectiveFrom: "2026-10-15T00:00:00.000Z",
				supersedesRateVersionId: original.id,
				inputMicrousdPerMillion: 3,
			});
			const outcomes = await Promise.all([
				publishProviderModelRate(db, replacement),
				publishProviderModelRate(db, {
					...replacement,
					id: crypto.randomUUID(),
				}),
			]);
			expect(outcomes.filter(Boolean)).toHaveLength(1);
			expect(
				await publishProviderModelRate(
					db,
					rate({
						effectiveFrom: "2026-10-05T00:00:00.000Z",
					}),
				),
			).toBeNull();
			expect(await findProviderModelRates(db, lookup)).toEqual([original]);
			expect(
				await findProviderModelRates(db, {
					...lookup,
					occurredAt: replacement.effectiveFrom,
				}),
			).toEqual([replacement]);
			expect(
				await findProviderModelRates(db, {
					...lookup,
					occurredAt: "2040-01-01T00:00:00.000Z",
				}),
			).toEqual([replacement]);
			const correction = rate({
				...replacement,
				id: crypto.randomUUID(),
				supersedesRateVersionId: replacement.id,
				inputMicrousdPerMillion: 4,
			});
			expect(await publishProviderModelRate(db, correction)).toEqual(
				correction,
			);
			expect(await findProviderModelRates(db, lookup)).toEqual([original]);
			expect(
				await findProviderModelRates(db, {
					...lookup,
					occurredAt: replacement.effectiveFrom,
				}),
			).toEqual([correction]);
			expect(
				(await listProviderModelRates(db)).find(
					(row) => row.id === original.id,
				),
			).toEqual(original);
		});

		it("selects adjacent context classes from total prompt tokens", async () => {
			const short = rate({ inputTokenMin: 0, inputTokenMax: 272001 });
			const long = rate({ inputTokenMin: 272001, inputTokenMax: null });
			expect(await publishProviderModelRate(db, short)).toEqual(short);
			expect(await publishProviderModelRate(db, long)).toEqual(long);
			expect(
				await publishProviderModelRate(
					db,
					rate({ inputTokenMin: 272000, inputTokenMax: null }),
				),
			).toBeNull();
			for (const [inputTokens, expected] of [
				[0, short.id],
				[272000, short.id],
				[272001, long.id],
			] as const)
				expect(
					(await findProviderModelRates(db, { ...lookup, inputTokens }))[0]?.id,
				).toBe(expected);
			expect(
				await publishProviderModelRate(
					db,
					rate({ supersedesRateVersionId: short.id, inputTokenMin: 272001 }),
				),
			).toBeNull();
		});

		it("retains reviewed fields, explicit zero and start-based event-time resolution", async () => {
			expect(await findProviderModelRates(db, lookup)).toEqual([]);
			const input = rate();
			expect(await publishProviderModelRate(db, input)).toEqual(input);
			expect(
				(await findProviderModelRates(db, lookup)).map((row) => row.id),
			).toEqual([input.id]);
			expect(
				await findProviderModelRates(db, {
					...lookup,
					occurredAt: "2040-01-01T00:00:00.000Z",
				}),
			).toEqual([input]);
			expect(
				await findProviderModelRates(db, { ...lookup, provider: "other" }),
			).toEqual([]);
			expect(
				await findProviderModelRates(db, { ...lookup, modelId: "model" }),
			).toEqual([]);
			expect(
				await findProviderModelRates(db, {
					...lookup,
					deploymentScope: "other",
				}),
			).toEqual([]);
		});

		it("fences duplicate publications, allows explicit replacements and paginates history", async () => {
			const outcomes = await Promise.all([
				publishProviderModelRate(db, rate()),
				publishProviderModelRate(db, rate()),
			]);
			expect(outcomes.filter(Boolean)).toHaveLength(1);
			const original = outcomes.find(Boolean)!;
			const replacement = rate({
				effectiveFrom: "2026-11-01T00:00:00.000Z",
				supersedesRateVersionId: original.id,
			});
			expect(
				await publishProviderModelRate(db, {
					...replacement,
					supersedesRateVersionId: null,
				}),
			).toBeNull();
			expect(await publishProviderModelRate(db, replacement)).toEqual(
				replacement,
			);
			const first = await listProviderModelRates(db, { limit: 1 });
			const second = await listProviderModelRates(db, {
				limit: 1,
				afterId: first[0]!.id,
			});
			expect(second).toHaveLength(1);
			expect(second[0]!.id).not.toBe(first[0]!.id);
		});

		it("corrects only an exact current leaf without changing historical versions", async () => {
			const original = rate();
			await publishProviderModelRate(db, original);
			expect(
				await publishProviderModelRate(
					db,
					rate({ supersedesRateVersionId: original.id, modelId: "other" }),
				),
			).toBeNull();
			expect(
				await publishProviderModelRate(
					db,
					rate({
						supersedesRateVersionId: original.id,
						effectiveFrom: "2026-09-01T00:00:00.000Z",
					}),
				),
			).toBeNull();
			const correction = rate({
				supersedesRateVersionId: original.id,
				inputMicrousdPerMillion: 0,
				publishedAt: "2026-12-01T00:00:00.000Z",
			});
			const outcomes = await Promise.all([
				publishProviderModelRate(db, correction),
				publishProviderModelRate(db, {
					...correction,
					id: crypto.randomUUID(),
				}),
			]);
			expect(outcomes.filter(Boolean)).toHaveLength(1);
			expect((await findProviderModelRates(db, lookup))[0]?.id).toBe(
				correction.id,
			);
			expect(
				(await listProviderModelRates(db)).find(
					(row) => row.id === original.id,
				),
			).toEqual(original);
			expect(
				await publishProviderModelRate(
					db,
					rate({ supersedesRateVersionId: original.id }),
				),
			).toBeNull();
			await expect(
				current.write(
					"DELETE FROM provider_model_rate_versions WHERE id = $1",
					original.id,
				),
			).rejects.toThrow();
		});

		it("rejects past ordinary publication, future verification and out-of-range rates", async () => {
			expect(
				await publishProviderModelRate(
					db,
					rate({ publishedAt: "2026-12-01T00:00:00.000Z" }),
				),
			).toBeNull();
			expect(
				await publishProviderModelRate(
					db,
					rate({ verifiedAt: "2027-01-01T00:00:00.000Z" }),
				),
			).toBeNull();
			for (const amount of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
				await expect(
					publishProviderModelRate(
						db,
						rate({ inputMicrousdPerMillion: amount }),
					),
				).rejects.toThrow();
			}
			expect(await listProviderModelRates(db)).toEqual([]);
		});

		// The Postgres table has no scope or start-timestamp CHECK yet.
		it.runIf(store === "d1")(
			"rejects malformed starts and empty scopes in stored rows",
			async () => {
				const original = rate();
				await publishProviderModelRate(db, original);
				for (const [column, value] of [
					["effective_from", "invalid"],
					["deployment_scope", ""],
					["deployment_scope", "   "],
					["deployment_scope", "\t\n"],
				])
					await expect(
						current.write(
							`UPDATE provider_model_rate_versions SET ${column} = $1 WHERE id = $2`,
							value!,
							original.id,
						),
					).rejects.toThrow();
				expect(await listProviderModelRates(db)).toEqual([original]);
			},
		);

		it("separates exact deployment scopes and rejects empty-scope publication", async () => {
			const exact = rate();
			const other = rate({
				deploymentScope: "another-account/region/deployment",
			});
			await publishProviderModelRate(db, exact);
			await publishProviderModelRate(db, other);
			expect(
				(await findProviderModelRates(db, lookup)).map((row) => row.id),
			).toEqual([exact.id]);
			expect(
				await findProviderModelRates(db, {
					...lookup,
					deploymentScope: "missing-account",
				}),
			).toEqual([]);
			for (const deploymentScope of ["", "   ", "\t\n"]) {
				expect(
					await publishProviderModelRate(db, rate({ deploymentScope })),
				).toBeNull();
				expect(
					await findProviderModelRates(db, { ...lookup, deploymentScope }),
				).toEqual([]);
			}
			expect(await listProviderModelRates(db)).toHaveLength(2);
		});

		it("returns no rate or invalid_usage for an unparseable event time", async () => {
			await publishProviderModelRate(db, rate());
			const bad = { ...lookup, occurredAt: "nope" };
			expect(await findProviderModelRates(db, bad)).toEqual([]);
			expect(await createProviderModelRateLookup(db)(bad)).toEqual([]);
			expect(
				await resolveVendorModelUsagePrice(db, bad, {
					inputTokens: 1,
					outputTokens: 1,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
				}),
			).toEqual({
				costUsd: null,
				rateVersionId: null,
				reason: "invalid_usage",
			});
		});

		it("resolves the latest correction leaf while retaining the whole exact-key chain", async () => {
			const original = rate();
			await publishProviderModelRate(db, original);
			const correctionA = rate({
				supersedesRateVersionId: original.id,
				inputMicrousdPerMillion: 2,
			});
			await publishProviderModelRate(db, correctionA);
			for (const mismatch of [
				{ provider: "other-provider" },
				{ deploymentScope: "other-scope" },
			]) {
				expect(
					await publishProviderModelRate(
						db,
						rate({ supersedesRateVersionId: correctionA.id, ...mismatch }),
					),
				).toBeNull();
			}
			const correctionB = rate({
				supersedesRateVersionId: correctionA.id,
				inputMicrousdPerMillion: 3,
			});
			expect(await publishProviderModelRate(db, correctionB)).toEqual(
				correctionB,
			);
			expect(
				await publishProviderModelRate(
					db,
					rate({ supersedesRateVersionId: correctionA.id }),
				),
			).toBeNull();
			expect(await findProviderModelRates(db, lookup)).toEqual([correctionB]);
			const history = await listProviderModelRates(db);
			expect(history).toHaveLength(3);
			for (const expected of [original, correctionA, correctionB])
				expect(history.find((row) => row.id === expected.id)).toEqual(expected);
		});

		it("lists only effective leaves for the exact estimate scenario", async () => {
			const original = rate();
			await publishProviderModelRate(db, original);
			const correction = rate({ supersedesRateVersionId: original.id });
			await publishProviderModelRate(db, correction);
			await publishProviderModelRate(
				db,
				rate({ deploymentScope: "other-account" }),
			);
			await publishProviderModelRate(
				db,
				rate({ modelId: "future", effectiveFrom: "2027-01-01T00:00:00.000Z" }),
			);
			const rows = await listEffectiveProviderModelRates(db, lookup);
			expect(rows.map((r) => r.id)).toEqual([correction.id]);
		});

		it("lists the same ordered rows for equivalent occurredAt spellings", async () => {
			for (const id of ["c", "a", "b"])
				await publishProviderModelRate(db, rate({ id, modelId: id }));
			await publishProviderModelRate(
				db,
				rate({ id: "later", effectiveFrom: "2026-10-01T00:00:00.500Z" }),
			);
			for (const occurredAt of [
				"2026-10-01T00:00:00Z",
				"2026-10-01T00:00:00.000Z",
			]) {
				const rows = await listEffectiveProviderModelRates(db, {
					...lookup,
					occurredAt,
				});
				expect(rows.map((r) => r.id)).toEqual(["a", "b", "c"]);
			}
			expect(
				await listEffectiveProviderModelRates(db, {
					...lookup,
					occurredAt: "not a date",
				}),
			).toEqual([]);
		});
	});

// D1 alone carries the pre-cutover migration history; Postgres starts at the final shape.
it("migrates a populated D1 correction chain without losing fields or references", async () => {
	const { sqlite, db } = d1Fixture(false);
	try {
		const original = rate();
		const correction = rate({
			supersedesRateVersionId: original.id,
			inputMicrousdPerMillion: 7,
		});
		const insertLegacy = (row: NewProviderModelRateVersionRow) => {
			sqlite
				.prepare(`INSERT INTO provider_model_rate_versions (
     id, provider, model_id, deployment_scope, input_token_min, input_token_max, effective_from, effective_until,
     input_microusd_per_million, output_microusd_per_million, cache_read_microusd_per_million, cache_write_microusd_per_million,
     currency, evidence_uri, evidence_digest, verified_at, published_at, published_by, change_reason, supersedes_rate_version_id
    ) VALUES (${Array(20).fill("?").join(",")})`)
				.run(
					row.id,
					row.provider,
					row.modelId,
					row.deploymentScope,
					row.inputTokenMin!,
					row.inputTokenMax!,
					row.effectiveFrom,
					"2026-11-01T00:00:00.000Z",
					row.inputMicrousdPerMillion,
					row.outputMicrousdPerMillion,
					row.cacheReadMicrousdPerMillion,
					row.cacheWriteMicrousdPerMillion,
					row.currency,
					row.evidenceUri,
					row.evidenceDigest,
					row.verifiedAt,
					row.publishedAt,
					row.publishedBy,
					row.changeReason,
					row.supersedesRateVersionId!,
				);
		};
		insertLegacy(original);
		insertLegacy(correction);
		const history = [original, correction].sort((a, b) =>
			a.id.localeCompare(b.id),
		);
		sqlite.exec("BEGIN");
		sqlite.exec(readFileSync(optionalExpiryMigration, "utf8"));
		sqlite.exec(readFileSync(removalMigration, "utf8"));
		sqlite.exec("COMMIT");
		expect(sqlite.prepare("PRAGMA foreign_keys").get()).toEqual({
			foreign_keys: 1,
		});
		expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
		expect(await listProviderModelRates(db)).toEqual(history);
		expect(await findProviderModelRates(db, lookup)).toEqual([correction]);
		expect(
			await findProviderModelRates(db, {
				...lookup,
				occurredAt: "2040-01-01T00:00:00.000Z",
			}),
		).toEqual([correction]);
		expect(
			sqlite
				.prepare("PRAGMA table_info(provider_model_rate_versions)")
				.all()
				.some((row) => row.name === "effective_until"),
		).toBe(false);

		expect(() =>
			sqlite
				.prepare("DELETE FROM provider_model_rate_versions WHERE id = ?")
				.run(original.id),
		).toThrow();
		const open = rate({ modelId: "new/model" });
		expect(await publishProviderModelRate(db, open)).toEqual(open);
	} finally {
		sqlite.close();
	}
});
