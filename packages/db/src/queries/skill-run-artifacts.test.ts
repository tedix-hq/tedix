import { DatabaseSync } from "node:sqlite";
import {
	afterEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vite-plus/test";
import type { DbClient } from "../client";
import { configureLogStore } from "../log-stores";
import { postgresClientView } from "../core-store/client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	getRunArtifact,
	listRunArtifacts,
	listRunArtifactsPage,
	listRunTimelineArtifacts,
	listRunWorkflowRuntimeObservationsForRuns,
} from "./artifact-reads";
import {
	listRunWorkflowCallArtifacts,
	listRunWorkflowStepArtifacts,
} from "./artifact-workflow-reads";
import { R2_BODY_THRESHOLD_BYTES, recordRunArtifact } from "./artifact-writes";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { skillRunArtifacts } from "../schema/cognitive";
import { tableDdl } from "../test/schema-ddl";

const org = { organizationId: "org-1" };
const paths = (rows: { path: string }[]) => rows.map((row) => row.path);
const d1Error = (message: string) =>
	new Error("Failed query: artifact", { cause: new Error(message) });
const overload = () => d1Error("D1_ERROR: Database is overloaded");
const blip = () => d1Error("D1_ERROR: Network connection lost.");

/** A D1 log partition: artifact rows only, ownership stays on the core store. */
function logPartition(onPrepare?: (query: string) => void) {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec("PRAGMA foreign_keys = OFF");
	for (const ddl of tableDdl(skillRunArtifacts)) sqlite.exec(ddl);
	const insert = sqlite.prepare(`
		INSERT INTO skill_run_artifacts
			(id, run_id, path, content_inline, attempt, created_at)
		VALUES (?, 'run-1', ?, '{}', ?, ?)
	`);
	return { insert, sqlite, binding: createD1Facade(sqlite, { onPrepare }) };
}

function attachPartition(db: DbClient, binding: D1Database) {
	configureLogStore(db, { LOGS_DB: binding }, [], postgresClientView(db));
}

async function postgresFixture(observe?: (query: string) => void) {
	const { db, close, engine } = await createMigratedPostgres(observe);
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug)
		VALUES ('org-1', 'Example', 'example');
		INSERT INTO tedis (id, organization_id, name, slug)
		VALUES ('tedi-1', 'org-1', 'Worker', 'worker');
		INSERT INTO skill_entries (id, organization_id, title, content)
		VALUES ('skill-1', 'org-1', 'Skill', '');
		INSERT INTO skill_runs (skill_revision, id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment)
		VALUES (1, 'run-1', 'org-1', 'skill-1', 'tedi-1', 'workflow-1', 'production'),
		       (1, 'other-run', 'org-1', 'skill-1', 'tedi-1', 'workflow-2', 'production');
	`);
	const insert = (
		id: string,
		path: string,
		attempt: number,
		createdAt: string,
	) =>
		engine.query(
			`
			INSERT INTO skill_run_artifacts (id, run_id, path, content_inline, attempt, created_at)
			VALUES ($1, 'run-1', $2, '{}', $3, $4)
		`,
			[id, path, attempt, createdAt],
		);
	const rowSummary = async () =>
		(
			await engine.query(
				"SELECT count(*)::int AS n, max(content_inline) AS c FROM skill_run_artifacts",
			)
		).rows[0];
	return { db, engine, insert, rowSummary };
}

describe("skill run artifact overload recovery", () => {
	afterEach(() => vi.useRealTimers());

	// Postgres answers over a real socket, so only the backoff timer is faked.
	const fakeBackoff = () => vi.useFakeTimers({ toFake: ["setTimeout"] });
	const socketTurns = async (done: () => boolean) => {
		for (let turn = 0; turn < 10_000 && !done(); turn++)
			await new Promise((resolve) => setImmediate(resolve));
		expect(done()).toBe(true);
	};

	it("continues the artifact read after one overload in a logs store", async () => {
		const main = await postgresFixture();
		let reads = 0;
		const logs = logPartition(() => {
			if (++reads === 1) throw overload();
		});
		logs.insert.run("saved", "steps/search.json", 1, "2026-01-01");
		attachPartition(main.db, logs.binding);
		fakeBackoff();
		const result = getRunArtifact(main.db, org, "run-1", "steps/search.json");
		await socketTurns(() => vi.getTimerCount() === 1);
		await vi.advanceTimersByTimeAsync(1_000);
		expect((await result)?.id).toBe("saved");
		expect(reads).toBe(2);
	});

	it("stops a sustained outage with the D1 cause in the engine-visible message", async () => {
		const main = await postgresFixture();
		const read = vi.fn(() => {
			throw overload();
		});
		attachPartition(main.db, logPartition(read).binding);
		fakeBackoff();
		// Cloudflare retains only name and message, not Error.cause.
		const result = getRunArtifact(
			main.db,
			org,
			"run-1",
			"steps/search.json",
		).catch((error) => ({ name: error.name, message: error.message }));
		for (const [attempt, delay] of [1_000, 2_000, 4_000, 8_000].entries()) {
			await socketTurns(() => vi.getTimerCount() === 1);
			await vi.advanceTimersByTimeAsync(delay - 1);
			expect(vi.getTimerCount()).toBe(1);
			expect(read).toHaveBeenCalledTimes(attempt + 1);
			await vi.advanceTimersByTimeAsync(1);
		}
		expect(await result).toEqual({
			name: "Error",
			message:
				"D1_OVERLOADED: artifact read failed after 5 attempts (15 seconds of backoff)",
		});
		expect(read).toHaveBeenCalledTimes(5);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each(["D1_ERROR: no such table", "upstream overloaded"])(
		"does not retry %s",
		async (message) => {
			const main = await postgresFixture();
			const error = new Error(message);
			const read = vi.fn(() => {
				throw error;
			});
			attachPartition(main.db, logPartition(read).binding);
			fakeBackoff();
			await expect(
				getRunArtifact(main.db, org, "run-1", "missing.json"),
			).rejects.toMatchObject({ cause: error });
			expect(read).toHaveBeenCalledTimes(1);
			expect(vi.getTimerCount()).toBe(0);
		},
	);
});

describe("skill run artifact writes", () => {
	it("hashes the persisted inline bytes and re-hashes a rewritten path", async () => {
		const selects: string[] = [];
		const { db } = await postgresFixture((query) => {
			if (/^select\b/i.test(query.trim())) selects.push(query);
		});
		const write = (value: unknown) =>
			recordRunArtifact(db, org, {
				runId: "run-1",
				path: "timeline.json",
				value,
			});
		const created = await write({ events: [] });
		expect(created.contentInline).toBe('{"events":[]}');
		expect(created.sha256).toBe(await sha256Hex('{"events":[]}'));
		selects.length = 0;
		await write({ events: ["step-1"] });
		// The pre-upsert lookup must not pull existing inline bodies from the database.
		expect(selects[0]).toMatch(/^select "id" from "skill_run_artifacts"/i);
		expect(selects[0]).not.toContain("content_inline");
		// A stale digest would falsely "prove" the old evidence.
		expect(
			(await getRunArtifact(db, org, "run-1", "timeline.json"))?.sha256,
		).toBe(await sha256Hex('{"events":["step-1"]}'));
	});

	it("updates the row a concurrent writer saved between the read and the insert", async () => {
		let competingWrite:
			| ReturnType<Awaited<ReturnType<typeof postgresFixture>>["insert"]>
			| undefined;
		const { db, insert } = await postgresFixture((query) => {
			if (
				!competingWrite &&
				/^insert into "skill_run_artifacts"/i.test(query.trim())
			) {
				competingWrite = insert(
					"art-other",
					"steps/judge.json",
					1,
					"2026-11-05 21:44:00",
				);
			}
		});
		const saved = await recordRunArtifact(db, org, {
			runId: "run-1",
			path: "steps/judge.json",
			value: { ok: true },
			attempt: 2,
		});
		await competingWrite;
		expect(saved.id).toBe("art-other");
		expect(saved.contentInline).toBe('{"ok":true}');
		expect(saved.attempt).toBe(2);
	});

	it("keeps small bodies inline and uploads bodies over 4 KiB before committing a pointer", async () => {
		const { db } = await postgresFixture();
		const objects = new Map<string, string>();
		const bucket = {
			put: async (key: string, value: string) => {
				objects.set(key, value);
			},
		} as unknown as R2Bucket;
		const write = (path: string, value: unknown, target = bucket) =>
			recordRunArtifact(db, org, { runId: "run-1", path, value }, target);
		const small = await write("small.json", { ok: true });
		expect(small.contentInline).toBe('{"ok":true}');
		expect(small.contentR2Key).toBeNull();
		expect(objects.size).toBe(0);
		const body = { text: "x".repeat(R2_BODY_THRESHOLD_BYTES) };
		const large = await write("large.json", body);
		expect(large.contentInline).toBeNull();
		expect(large.sizeBytes).toBeGreaterThan(R2_BODY_THRESHOLD_BYTES);
		expect(objects.get(large.contentR2Key!)).toBe(JSON.stringify(body));
		expect(large.sha256).toBe(await sha256Hex(JSON.stringify(body)));
		const failing = {
			put: async () => {
				throw new Error("unavailable");
			},
		} as unknown as R2Bucket;
		await expect(write("failed.json", body, failing)).rejects.toThrow(
			"unavailable",
		);
		expect(await getRunArtifact(db, org, "run-1", "failed.json")).toBeNull();
	});
});

describe("skill workflow artifact pages", () => {
	it.each(["a D1 log partition", "Postgres"])(
		"reads only requested inline bodies on %s while preserving page metadata",
		async (store) => {
			const statements: string[] = [];
			const observe = (query: string) => statements.push(query);
			let { db, insert } = await postgresFixture(
				store === "Postgres" ? observe : undefined,
			);
			if (store !== "Postgres") {
				const logs = logPartition(observe);
				attachPartition(db, logs.binding);
				insert = logs.insert.run.bind(logs.insert) as never;
			}
			const operational = [
				"steps/search.json",
				"epochs/12/steps/search.json",
				"epochs/12/manifest.json",
				`epochs/12/manifests/${"a".repeat(64)}.json`,
				"manifest.json",
				"timeline.json",
			];
			const arbitrary = [
				"report.json",
				"epochs/12x/steps/search.json",
				"epochs/12/output/manifest.json",
				`epochs/12/manifests/${"A".repeat(64)}.json`,
			];
			for (const [index, path] of [...operational, ...arbitrary].entries()) {
				await insert(`artifact-${index}`, path, 1, "2026-07-12T00:00:00.000Z");
			}
			const full = await listRunArtifactsPage(db, org, "run-1");
			expect(full.map((row) => row.contentInline)).toEqual(
				Array(operational.length + arbitrary.length).fill("{}"),
			);
			expect(
				await listRunArtifactsPage(db, org, "run-1", {
					inlineContent: "operational",
				}),
			).toEqual(
				full.map((row) => ({
					...row,
					contentInline: operational.includes(row.path) ? "{}" : null,
				})),
			);
			statements.length = 0;
			expect(
				await listRunArtifactsPage(db, org, "run-1", {
					inlineContent: "none",
					offset: 1,
					limit: 3,
				}),
			).toEqual(
				full.slice(1, 4).map((row) => ({ ...row, contentInline: null })),
			);
			expect(statements).toHaveLength(1);
			expect(statements[0]).not.toContain("content_inline");
		},
	);

	it("selects executed, compatible, and blocked runtime observations", async () => {
		const { db, insert } = await postgresFixture();
		const hash = "a".repeat(64);
		const runtimePaths = [
			`epochs/0/manifests/${hash}.json`,
			`epochs/0/runtime-compatible/${hash}.json`,
			`epochs/0/runtime-drift/${hash}.json`,
			"epochs/0/runtime-pin.json",
		];
		for (const [index, path] of runtimePaths.entries()) {
			await insert(
				`runtime-${index}`,
				path,
				1,
				`2026-07-12T00:00:0${index}.000Z`,
			);
		}
		expect(
			paths(
				await listRunWorkflowRuntimeObservationsForRuns(db, org, ["run-1"]),
			),
		).toEqual(runtimePaths.slice(0, 3));
	});

	it("applies exact step-name filtering before SQL pagination", async () => {
		const { db, insert } = await postgresFixture();
		for (let index = 0; index < 600; index++) {
			await insert(
				`other-${index}`,
				`epochs/0/steps/x:other/1/attempts/${index + 1}.json`,
				index + 1,
				`2026-07-11T00:${String(index).padStart(4, "0")}`,
			);
		}
		const target = (attempt: number) =>
			`epochs/0/steps/x:target/1/attempts/${attempt}.json`;
		await insert("target-1", target(1), 1, "2026-07-12T00:00:00.000Z");
		await insert("target-2", target(2), 2, "2026-07-12T00:00:01.000Z");
		const page = async (offset: number) =>
			paths(
				await listRunWorkflowStepArtifacts(db, org, "run-1", {
					stepName: "target",
					kind: "attempt",
					limit: 1,
					offset,
				}),
			);
		expect(await page(0)).toEqual([target(1)]);
		expect(await page(1)).toEqual([target(2)]);
	});

	it("uses the runtime's dot-safe step segment for SQL-first filtering", async () => {
		const { db, insert } = await postgresFixture();
		const dot = "epochs/0/steps/x:report%2Epublish/1/attempts/1.json";
		const doubleDot = "epochs/0/steps/x:hidden%2E%2Estep/1/attempts/1.json";
		await insert("dot-step", dot, 1, "2026-07-12T00:00:00.000Z");
		await insert("double-dot-step", doubleDot, 1, "2026-07-12T00:00:01.000Z");
		const step = async (stepName: string) =>
			paths(await listRunWorkflowStepArtifacts(db, org, "run-1", { stepName }));
		expect(await step("report.publish")).toEqual([dot]);
		expect(await step("hidden..step")).toEqual([doubleDot]);
	});

	it("applies step and attempt filters before tool-call pagination", async () => {
		const { db, insert } = await postgresFixture();
		for (let index = 0; index < 550; index++) {
			await insert(
				`call-${index}`,
				`epochs/0/steps/x:other/1/attempts/1/calls/run/${index + 1}.json`,
				1,
				`2026-07-11T00:${String(index).padStart(4, "0")}`,
			);
		}
		const late = "epochs/0/steps/x:target/1/attempts/3/calls/run/1.json";
		await insert("late-call", late, 3, "2026-07-12T00:00:00.000Z");
		const rows = await listRunWorkflowCallArtifacts(db, org, "run-1", {
			stepName: "target",
			attempt: 3,
			limit: 10,
		});
		expect(paths(rows)).toEqual([late]);
	});

	it("does not project timeline summaries as step or call evidence", async () => {
		const { db, insert } = await postgresFixture();
		await insert("timeline", "timeline.json", 1, "2026-07-11T00:00:00.000Z");
		expect(await listRunWorkflowStepArtifacts(db, org, "run-1")).toEqual([]);
		expect(await listRunWorkflowCallArtifacts(db, org, "run-1")).toEqual([]);
	});
});

describe("compact timeline artifact reads", () => {
	it("reads over 128 inline rows in one query and filters the run and exact epoch", async () => {
		const { db, insert } = await postgresFixture();
		const createdAt = "2026-01-01T00:00:00Z";
		for (let index = 0; index < 300; index++) {
			await insert(
				`event-${index}`,
				`timeline/epochs/3/steps/${index}.json`,
				1,
				createdAt,
			);
		}
		await insert("marker", "timeline/epochs/3/coverage.json", 1, createdAt);
		await insert("previous", "timeline/epochs/2/steps/old.json", 1, createdAt);
		await insert(
			"next-prefix",
			"timeline/epochs/30/steps/other.json",
			1,
			createdAt,
		);
		await insert("original", "epochs/3/steps/original.json", 1, createdAt);
		await recordRunArtifact(db, org, {
			runId: "other-run",
			path: "timeline/epochs/3/steps/other.json",
			value: { other: true },
		});
		const rows = await listRunTimelineArtifacts(db, org, "run-1", 3);
		expect(rows).toHaveLength(301);
		expect(
			rows.every(
				(row) =>
					row.contentInline === "{}" &&
					row.contentR2Key === null &&
					row.runId === "run-1" &&
					row.path.startsWith("timeline/epochs/3/"),
			),
		).toBe(true);
		expect(rows.some((row) => row.path.endsWith("coverage.json"))).toBe(true);
		expect(await listRunTimelineArtifacts(db, org, "run-1", 4)).toEqual([]);
	});
});

describe("artifact reads across retention stores", () => {
	it("uses the core gadget workspace to scope archived artifact reads", async () => {
		const main = await postgresFixture();
		const logs = logPartition();
		await main.engine.exec(`
			INSERT INTO os_gadget_executions
			 (id, organization_id, workspace_id, gadget_id, status, granted_capabilities,
			  policy_decision, created_by_kind, created_by_id)
			VALUES ('gadget-run', 'org-1', 'workspace-1', 'gadget', 'completed', '[]',
			        '{}', 'user', 'user-1');
		`);
		logs.insert.run("saved", "timeline.json", 1, "2026-01-01");
		logs.sqlite.exec("UPDATE skill_run_artifacts SET run_id = 'gadget-run'");
		attachPartition(main.db, logs.binding);

		const read = (organizationId: string, workspaceId: string) =>
			getRunArtifact(
				main.db,
				{ organizationId, workspaceId },
				"gadget-run",
				"timeline.json",
			);
		expect(await read("org-1", "workspace-2")).toBeNull();
		expect(await read("org-2", "workspace-1")).toBeNull();
		expect((await read("org-1", "workspace-1"))?.id).toBe("saved");
	});

	it.each([
		{ timing: "same second", order: [0, 1, 2, 3, 4, 5] },
		{ timing: "crosses a second boundary", order: [0, 1, 5, 2, 3, 4] },
	])(
		"merges five moved artifacts, preserves R2 pointers and paginates after deduplication ($timing)",
		async ({ timing, order }) => {
			const main = await postgresFixture();
			const logs = logPartition();
			const moved = [];
			for (let index = 0; index < 5; index++) {
				const artifact = {
					id: `moved-${index}`,
					path: `evidence/${index}.json`,
					contentR2Key: `run-1/bodies/moved-${index}`,
					sha256: "a".repeat(64),
				};
				logs.insert.run(
					artifact.id,
					artifact.path,
					1,
					timing === "crosses a second boundary" && index >= 2
						? "2026-01-01 00:00:01"
						: "2026-01-01 00:00:00",
				);
				logs.sqlite
					.prepare(
						"UPDATE skill_run_artifacts SET content_inline = NULL, content_r2_key = ?, sha256 = ? WHERE id = ?",
					)
					.run(artifact.contentR2Key, artifact.sha256, artifact.id);
				moved.push(artifact);
			}
			await main.insert(
				moved[0]!.id,
				"evidence/0.json",
				1,
				"2026-01-01 00:00:00",
			);
			// This row shares the first write's timestamp, even if later writes cross a second.
			await main.insert(
				"main-only",
				"evidence/5.json",
				1,
				"2026-01-01 00:00:00",
			);
			attachPartition(main.db, logs.binding);
			const evidence = (indexes: number[]) =>
				indexes.map((index) => `evidence/${index}.json`);
			const all = await listRunArtifacts(main.db, org, "run-1");
			expect(paths(all)).toEqual(evidence(order));
			expect(all[0]?.contentInline).toBe("{}");
			for (const artifact of moved) {
				const read = await getRunArtifact(main.db, org, "run-1", artifact.path);
				expect(read?.id).toBe(artifact.id);
				if (artifact !== moved[0]) {
					// The caller's digest is persisted for R2 bytes this layer never sees.
					expect(read?.contentInline).toBeNull();
					expect(read?.contentR2Key).toBe(artifact.contentR2Key);
					expect(read?.sha256).toBe(artifact.sha256);
				}
			}
			expect(
				paths(
					await listRunArtifactsPage(main.db, org, "run-1", {
						limit: 3,
						offset: 2,
					}),
				),
			).toEqual(evidence(order.slice(2, 5)));
			expect(await listRunArtifacts(main.db, org, "run-other")).toEqual([]);
		},
	);
});

describe("skill run artifact write recovery", () => {
	it("retries the pre-upsert lookup and takes the update path when a replayed insert already committed", async () => {
		const value = { ok: true };
		let reads = 0;
		let inserts = 0;
		let committed: Promise<unknown> | undefined;
		const { db, insert, rowSummary } = await postgresFixture((query) => {
			const trimmed = query.trim();
			if (
				/^select "id" from "skill_run_artifacts"/i.test(trimmed) &&
				++reads === 1
			)
				throw blip();
			if (
				/^insert into "skill_run_artifacts"/i.test(trimmed) &&
				++inserts === 1
			) {
				// The first insert commits, then its response is lost.
				committed = insert("committed", "steps/a.json", 1, "2026-01-01");
				throw blip();
			}
		});
		const put = vi.fn(async () => null);
		const saved = await recordRunArtifact(
			db,
			org,
			{ runId: "run-1", path: "steps/a.json", value },
			{ put } as unknown as R2Bucket,
		);
		await committed;
		expect(saved.id).toBe("committed");
		expect(reads).toBe(3); // failed pre-upsert, retried pre-upsert, raced id lookup
		expect(inserts).toBe(2);
		expect(await rowSummary()).toEqual({ n: 1, c: '{"ok":true}' });
	});

	it("uploads a large body once when the pre-upsert read is retried", async () => {
		let reads = 0;
		const { db } = await postgresFixture((query) => {
			if (
				/^select "id" from "skill_run_artifacts"/i.test(query.trim()) &&
				++reads === 1
			)
				throw overload();
		});
		const put = vi.fn(async () => null);
		const saved = await recordRunArtifact(
			db,
			org,
			{ runId: "run-1", path: "large.json", value: "x".repeat(5_000) },
			{ put } as unknown as R2Bucket,
		);
		expect(saved.contentR2Key).toBeTruthy();
		expect(reads).toBe(2);
		expect(put).toHaveBeenCalledTimes(1);
	});

	it("does not retry a non-transient write failure", async () => {
		let updates = 0;
		const { db, insert } = await postgresFixture((query) => {
			if (/^update "skill_run_artifacts"/i.test(query.trim())) {
				updates++;
				throw new Error("D1_ERROR: no such column");
			}
		});
		await insert("saved", "timeline.json", 1, "2026-01-01");
		await expect(
			recordRunArtifact(db, org, {
				runId: "run-1",
				path: "timeline.json",
				value: {},
			}),
		).rejects.toThrow();
		expect(updates).toBe(1);
	});
});
