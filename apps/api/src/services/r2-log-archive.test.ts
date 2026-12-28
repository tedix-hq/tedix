import { createRouterClient } from "@orpc/server";
import { execFileSync } from "node:child_process";
import {
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { renderLogsDbSchema } from "../../../../packages/db/scripts/logs-db-schema";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { configureLogStore } from "@tedix/db/log-stores";
import { postgresClientView } from "@tedix/db/core-store/client";
import { readAuditEventById } from "../../../../packages/db/src/queries/audit-delivery/read";
import {
	getAuditEventsByResource,
	readAuditDailyExportPage,
	searchAuditEvents,
} from "@tedix/db/queries/audit/search";
import { readAnalyticsAuditActivityHistory } from "@tedix/db/queries/analytics-audit/activity";
import { newestArchivedAuditTime } from "@tedix/db/queries/analytics-audit/archive";
import { getAnalyticsAppFreshness } from "@tedix/db/queries/analytics-audit/freshness";
import { listGovernanceAuditEvents } from "@tedix/db/queries/governance-overview";
import { listArchivedHomeRunAuditReferences } from "@tedix/db/queries/kernel-home-run-trace";
import { parquetColumnsForRetentionTable } from "@tedix/db/queries/d1-retention-archive";
import { listPgRetentionPartitions } from "@tedix/db/queries/d1-retention-partitions";
import { getD1RetentionTableSpec } from "@tedix/db/queries/d1-retention-tables";
import { listActiveBillingAgents } from "@tedix/db/queries/billing/active-agents";
import {
	readExternalAgentAttributionById,
	readExternalAgentMcpAttributionBeforeWrite,
} from "../../../../packages/db/src/queries/external-agent-identity/attribution";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedCoreTedi,
	seedUnchecked,
} from "../../test/core-postgres";
import {
	getRunArtifact,
	listRunArtifacts,
} from "@tedix/db/queries/artifact-reads";
import { getProviderCostEvidenceRelationships } from "@tedix/db/queries/billing/provider-cost-evidence";
import { listKernelRequestEvents } from "@tedix/db/queries/kernel-requests/requests";
import { listKernelRuntimeEvents } from "@tedix/db/queries/kernel-runtime-events/reads";
import {
	listWithdrawnSteeringMessageIds,
	steeringWithdrawalEventId,
} from "@tedix/db/queries/kernel-runtime-steering";
import { listTediConversationTranscriptRows } from "@tedix/db/queries/tedi-conversations";
import { listTediRuntimeEventsForRouter } from "@tedix/db/queries/tedi-runtime-events";
import { listOrgCallCostLedger } from "@tedix/db/queries/usage-ledger";
import { auditDeliveryOutbox } from "@tedix/db/schema-pg/tables/access";
import {
	auditMetadataRefs,
	d1RetentionPolicies,
} from "@tedix/db/schema-pg/tables/platform";
import { skillRunArtifacts } from "@tedix/db/schema-pg/tables/skills";
import {
	getRetentionPartitionSpec,
	retentionPartitionDdlOptions,
	retentionPartitionMonth,
	retentionPartitionOfStatement,
} from "@tedix/db/schema-pg/retention-partitions";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createTestPostgres } from "@tedix/db/test/test-postgres";
import { pgTableDdl } from "@tedix/db/test/pg-schema-ddl";
import {
	LOG_ARCHIVE_FORMAT,
	type LogArchivePartition,
} from "@tedix/db/utils/log-archive";
import { decodeParquet } from "@tedix/db/utils/parquet";
import { encodeParquet } from "@tedix/db/utils/parquet-encode";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { BaseContext } from "../rpc/orpc";
import { listEventsRoute } from "../rpc/routers/cognitive-runtime/events";
import { skillsGetRunArtifact } from "../rpc/routers/cognitive-skill-runs/artifacts";
import { skillsListWorkflowToolCalls } from "../rpc/routers/cognitive-skill-runs/run-reads";
import { runD1Retention } from "./d1-retention-archive";
import { configureApiLogArchive } from "./api-log-archive";
import {
	createR2ParquetLogArchiveSource,
	pgArchiveObjectKey,
	pgArchiveReceiptKey,
} from "./r2-log-archive";

interface StoredObject {
	body: Uint8Array;
	sha256: string;
}

function createMemoryR2() {
	const store = new Map<string, StoredObject>();
	const toR2Object = (key: string, entry: StoredObject) => ({
		key,
		etag: entry.sha256,
		size: entry.body.byteLength,
		checksums: { toJSON: () => ({ sha256: entry.sha256 }) },
		async arrayBuffer() {
			return entry.body.slice().buffer;
		},
		async text() {
			return new TextDecoder().decode(entry.body);
		},
	});
	const get = (key: string) => {
		const entry = store.get(key);
		return entry ? toR2Object(key, entry) : null;
	};
	const bucket = {
		async put(key: string, value: Uint8Array | string) {
			const bytes =
				typeof value === "string"
					? new TextEncoder().encode(value)
					: value.slice();
			const entry: StoredObject = {
				body: bytes,
				sha256: await sha256Hex(bytes),
			};
			store.set(key, entry);
			return toR2Object(key, entry);
		},
		async head(key: string) {
			return get(key);
		},
		async get(key: string, options?: { range: R2Range & { length: number } }) {
			const entry = store.get(key);
			if (!entry || !options) return get(key);
			const { offset = 0, length } = options.range as {
				offset?: number;
				length: number;
			};
			const body = entry.body.slice(offset, offset + length);
			return toR2Object(key, { ...entry, body });
		},
		async delete(key: string) {
			store.delete(key);
		},
		async list({ prefix = "" } = {}) {
			const objects = [...store.entries()]
				.filter(([key]) => key.startsWith(prefix))
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([key, entry]) => toR2Object(key, entry));
			return { objects, truncated: false, cursor: undefined };
		},
	} as unknown as R2Bucket;
	return { bucket, store };
}

const NOW = new Date("2026-11-28T12:00:00.000Z");

async function archiveRows(
	bucket: R2Bucket,
	table: string,
	ownerId: string,
	month: string,
	id: string,
	rows: Parameters<typeof encodeParquet>[1],
) {
	const objectKey = pgArchiveObjectKey(table, ownerId, month, id);
	const bytes = encodeParquet(
		parquetColumnsForRetentionTable(getD1RetentionTableSpec(table)!),
		rows,
	);
	const identity = {
		table,
		ownerId,
		month,
		objectKey,
		format: LOG_ARCHIVE_FORMAT,
		rowCount: rows.length,
	};
	const verifiedAt = NOW.toISOString();
	const partition: LogArchivePartition = {
		...retentionPartitionMonth(month),
		...identity,
		id,
		createdAt: verifiedAt,
		receipt: {
			...identity,
			id: `receipt-${id}`,
			partitionId: id,
			checksum: `sha256:${await sha256Hex(bytes)}`,
			verifiedAt,
		},
	};
	await bucket.put(objectKey, bytes);
	await bucket.put(
		pgArchiveReceiptKey(table, ownerId, month, id),
		JSON.stringify(partition),
	);
	return objectKey;
}

describe("R2 Parquet archive pagination", () => {
	it.each([
		["asc", ["2026-06-05", "2026-06-06"], ["2026-06-07", "2026-07-05"]],
		["desc", ["2026-08-07", "2026-08-06"], ["2026-08-05", "2026-07-07"]],
	] as const)(
		"only downloads the first Parquet object when it fills a %s page",
		async (order, firstIds, nextIds) => {
			const { bucket } = createMemoryR2();
			const table = "kernel_runtime_events";
			const ownerId = "org-alpha";
			const objectKeys = new Map<string, string>();
			for (const month of ["2026-06", "2026-07", "2026-08"]) {
				const id = `partition-${month}`;
				const rows = ["07", "05", "06"].map((day) => ({
					id: `${month}-${day}`,
					organization_id: ownerId,
					created_at: `${month}-${day}T00:00:00.000Z`,
				}));
				objectKeys.set(
					month,
					await archiveRows(bucket, table, ownerId, month, id, rows),
				);
			}

			const get = vi.spyOn(bucket, "get");
			const parquetGets = () =>
				get.mock.calls
					.map(([key]) => key)
					.filter((key) => key.endsWith(".parquet"));
			const archive = createR2ParquetLogArchiveSource(bucket);
			const request = { table, ownerId, order, limit: 2 };
			const first = await archive.readPage(request);
			expect(first.rows.map(({ id }) => id)).toEqual(firstIds);
			expect(first.hasMore).toBe(true);
			const firstObject = objectKeys.get(firstIds[0].slice(0, 7));
			expect(parquetGets()).toEqual([firstObject]);

			get.mockClear();
			const next = await archive.readPage({
				...request,
				cursor: first.nextCursor,
			});
			expect(next.rows.map(({ id }) => id)).toEqual(nextIds);
			expect(parquetGets()).toEqual([firstObject, objectKeys.get("2026-07")]);
		},
	);
});

const auditSpec = getRetentionPartitionSpec("audit_events")!;
const kernelSpec = getRetentionPartitionSpec("kernel_runtime_events")!;
const cronSpec = getRetentionPartitionSpec("platform_cron_executions")!;
const tiedTimestamp = "2026-06-12T09:00:00.000Z";

/** Convert two sealed logs databases and serve only their archive objects. */
async function archiveSealedSources(
	seed: (sqlite: DatabaseSync, source: string) => void,
	options?: { tables: string[]; runOwners: Record<string, string> },
) {
	const root = mkdtempSync(join(tmpdir(), "sealed-logs-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const output = join(root, "objects");
	const snapshots = ["source-one", "source-two"].map((source) => {
		const snapshot = join(root, `${source}.sqlite`);
		const sqlite = new DatabaseSync(snapshot);
		try {
			sqlite.exec(renderLogsDbSchema());
			sqlite
				.prepare("INSERT INTO log_partition VALUES (?, 'sealed', ?, ?, ?)")
				.run(source, tiedTimestamp, "2026-11-26T00:00:00.000Z", tiedTimestamp);
			seed(sqlite, source);
		} finally {
			sqlite.close();
		}
		return snapshot;
	});
	const flags: string[] = [];
	if (options) {
		const runOwners = join(root, "run-owners.json");
		writeFileSync(runOwners, JSON.stringify(options.runOwners));
		flags.push("--tables", options.tables.join(","), "--run-owners", runOwners);
	}
	const convert = (mode: string) =>
		JSON.parse(
			execFileSync(
				"bun",
				[
					resolve(
						import.meta.dirname,
						"../../../../packages/db/scripts/sealed-log-archive.ts",
					),
					mode,
					output,
					...snapshots,
					...flags,
				],
				{ stdio: "pipe" },
			).toString(),
		);
	convert("build");
	const { bucket, store } = createMemoryR2();
	const keys = readdirSync(output, { recursive: true, encoding: "utf8" });
	for (const key of keys)
		if (key.startsWith("pg-archive/") && /\.(json|keys|parquet)$/.test(key))
			await bucket.put(key, Uint8Array.from(readFileSync(join(output, key))));
	const { db, engine } = await migratedCoreFixture();
	configureLogStore(
		db,
		{},
		[createR2ParquetLogArchiveSource(bucket)],
		postgresClientView(db),
	);
	return {
		db,
		engine,
		bucket,
		store,
		snapshots,
		output,
		keys,
		verify: () => convert("verify"),
	};
}

it("reads both disconnected sources for exact receipts, billing and paged daily exports", async () => {
	const organizationId = "org-alpha";
	const periodEnd = "2026-06-13T00:00:00.000Z";
	const { db, bucket, store, snapshots, output, keys, verify } =
		await archiveSealedSources((sqlite, source) => {
			const id = source === "source-one" ? "A" : "a";
			sqlite
				.prepare("INSERT INTO audit_metadata_refs VALUES (?, 'ref', 'app', ?)")
				.run(organizationId, source);
			sqlite
				.prepare(
					"INSERT INTO audit_events (id, organization_id, actor_id, actor_type, action, resource_type, timestamp, metadata) VALUES (?, ?, ?, 'user', 'read', 'item', ?, ?)",
				)
				.run(
					id,
					organizationId,
					id,
					Date.parse(tiedTimestamp) / 1000,
					JSON.stringify({
						_r: { a: "ref" },
						subjectIsActor: true,
						traceId: source,
					}),
				);
			const receipt = sqlite.prepare(
				"INSERT INTO external_agent_attributions (id, organization_id, principal_id, session_id, target_type, target_id, role, occurred_at) VALUES (?, ?, ?, ?, 'mcp_execution', ?, 'executor', ?)",
			);
			receipt.run(
				id,
				organizationId,
				id,
				`session-${id}`,
				`target-${id}`,
				tiedTimestamp,
			);
			receipt.run(
				`${id}-end`,
				organizationId,
				id,
				`session-${id}`,
				`end-${id}`,
				periodEnd,
			);
		});
	expect(verify().objects).toBe(14);
	for (const extension of [".parquet", ".keys", ".catalog.json"]) {
		const file = join(
			output,
			keys.find((key) => key.endsWith(extension))!,
		);
		const intact = readFileSync(file);
		writeFileSync(file, "corrupt");
		expect(verify).toThrow();
		writeFileSync(file, intact);
	}
	for (const id of ["A", "a"]) {
		const key = {
			organizationId,
			targetType: "mcp_execution",
			targetId: `target-${id}`,
			role: "executor",
			principalId: id,
		} as const;
		expect(
			await readExternalAgentAttributionById(db, organizationId, id),
		).toMatchObject({ id, metadata: {} });
		expect(
			await readExternalAgentMcpAttributionBeforeWrite(db, key, tiedTimestamp),
		).toMatchObject({ principalId: id, targetId: key.targetId });
		expect(
			await readExternalAgentAttributionById(db, "org-beta", id),
		).toBeUndefined();
	}
	const agents = await listActiveBillingAgents(db, {
		organizationId,
		periodStart: tiedTimestamp,
		periodEnd,
	});
	expect(
		agents.map(({ id, lastActivityAt }) => [id, lastActivityAt]).sort(),
	).toEqual([
		["A", tiedTimestamp],
		["a", tiedTimestamp],
	]);
	const request = {
		organizationId,
		startDate: tiedTimestamp,
		endDate: periodEnd,
		limit: 1,
	};
	const first = await readAuditDailyExportPage(db, request);
	expect((await searchAuditEvents(db, request)).total).toBe(2);
	expect(
		(await searchAuditEvents(db, { ...request, actorId: "A" })).data,
	).toMatchObject([
		{
			id: "A",
			traceId: "source-one",
			metadata: { appId: "source-one", subjectUserId: "A" },
		},
	]);
	expect(first[0]).toMatchObject({
		traceId: "source-two",
		metadata: { appId: "source-two", subjectUserId: "a" },
	});
	expect(first.map((row) => row.id)).toEqual(["a"]);
	expect(
		(
			await readAuditDailyExportPage(db, {
				...request,
				cursor: { timestamp: tiedTimestamp, id: "a" },
			})
		).map((row) => row.id),
	).toEqual(["A"]);

	// While a source is still bound, its uploaded archive must neither count its
	// rows again nor fail its reads.
	const sqlite = new DatabaseSync(snapshots[0]!, { readOnly: true });
	onTestFinished(() => sqlite.close());
	const env = { LOGS_DB_1: createD1Facade(sqlite), TEDI_R2_BUCKET: bucket };
	configureLogStore(db, env, [], postgresClientView(db));
	configureApiLogArchive(db, env as unknown as CloudflareEnv);
	const damageCatalog = (source: string) =>
		bucket.put(
			[...store.keys()].find(
				(key) =>
					key.includes("/audit_events/") &&
					key.endsWith(`${source}.catalog.json`),
			)!,
			"damaged",
		);
	await damageCatalog("source-one");
	const overlapping = await searchAuditEvents(db, { ...request, limit: 10 });
	expect(overlapping.total).toBe(2);
	expect(overlapping.data.map(({ id }) => id).sort()).toEqual(["A", "a"]);
	await damageCatalog("source-two");
	await expect(searchAuditEvents(db, request)).rejects.toThrow();
});

it("reads run events, run files, costs and request history of disconnected sources", async () => {
	const organizationId = "org-alpha";
	const at = (minute: number) => `2026-09-01T00:0${minute}:00.000Z`;
	const withdrawn = steeringWithdrawalEventId(organizationId, "steer");
	const { db, engine, verify } = await archiveSealedSources(
		(sqlite, source) => {
			const first = source === "source-one";
			const insert = (
				table: string,
				...rows: Record<string, string | number | null>[]
			) => {
				for (const row of rows)
					sqlite
						.prepare(
							`INSERT INTO ${table} (${Object.keys(row).join(",")}) VALUES (${Object.keys(
								row,
							)
								.map(() => "?")
								.join(",")})`,
						)
						.run(...Object.values(row));
			};
			const event = (id: string, kind: string, minute: number) => ({
				id,
				organization_id: organizationId,
				kind,
				conversation_id: "chat",
				run_id: "run-1",
				runtime_backend: "custom",
				payload: JSON.stringify({ text: `Text ${id}` }),
				created_at: at(minute),
			});
			const tedi = { tedi_id: "tedi-1" };
			insert(
				"tedi_runtime_events",
				...(first
					? [
							{ ...event("t1", "run.started", 1), ...tedi },
							{ ...event("t2", "message.received", 2), ...tedi },
						]
					: [
							{ ...event("t3", "message.completed", 3), ...tedi },
							{ ...event("t4", "message.completed", 4), tedi_id: "tedi-2" },
							{
								...event("t5", "message.completed", 5),
								...tedi,
								organization_id: "org-beta",
							},
						]),
			);
			insert(
				"kernel_runtime_events",
				...(first
					? [
							event("k1", "message.received", 1),
							{
								...event(withdrawn, "message.progress", 2),
								message_id: "steer",
							},
						]
					: [event("k3", "message.completed", 3)]),
			);
			const file = (id: string, run: string, minute: number) => ({
				id,
				run_id: run,
				path: `${id}.json`,
				content_inline: "{}",
				created_at: at(minute),
			});
			insert(
				"skill_run_artifacts",
				...(first
					? [file("f1", "run-1", 1), file("lost", "run-unknown", 1)]
					: [file("f2", "run-1", 2), file("f3", "run-beta", 3)]),
			);
			const cost = (id: string, day: string) => ({
				id,
				org_id: organizationId,
				gateway_log_id: `log-${id}`,
				gateway_id: "gateway",
				snapshot_at: day,
				model: "fictional-model",
				estimated_cost_usd: 0.01,
				created_at: at(1),
			});
			insert(
				"tedi_call_costs",
				...(first
					? [cost("c1", "2026-08-01")]
					: [cost("c2", "2026-09-01"), cost("c3", "2026-09-02")]),
			);
			insert("billing_usage_quarantines", {
				id: first ? "q1" : "q2",
				gateway_log_id: first ? "log-c1" : "log-c2",
				// Usage can be quarantined because it names no organization.
				organization_id: first ? organizationId : null,
				reason: "fictional",
				source_snapshot_at: at(1),
				created_at: at(1),
			});
			const change = (id: string, version: number, owner: string) => ({
				id,
				organization_id: organizationId,
				owner_user_id: owner,
				request_id: "request-1",
				version,
				snapshot: "{}",
				created_at: at(version),
			});
			insert(
				"kernel_request_events",
				...(first
					? [change("r1", 1, "user-1")]
					: [change("r2", 2, "user-1"), change("r3", 3, "user-2")]),
			);
		},
		{
			tables: [
				"tedi_runtime_events",
				"kernel_runtime_events",
				"skill_run_artifacts",
				"tedi_call_costs",
				"billing_usage_quarantines",
				"kernel_request_events",
			],
			runOwners: { "run-1": organizationId, "run-beta": "org-beta" },
		},
	);
	expect(
		verify().totals.filter(
			({ table }: { table: string }) => table === "skill_run_artifacts",
		),
	).toEqual([
		{ source: "source-one", table: "skill_run_artifacts", rows: 1, unowned: 1 },
		{ source: "source-two", table: "skill_run_artifacts", rows: 2, unowned: 0 },
	]);
	await seedUnchecked(
		engine,
		`INSERT INTO skill_runs (id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment, skill_revision)
		VALUES ('run-1', 'org-alpha', 'skill', 'tedi-1', 'workflow-1', 'production', 1),
		       ('run-beta', 'org-beta', 'skill', 'tedi-1', 'workflow-2', 'production', 1)`,
	);
	const ids = (rows: readonly { id: string }[]) => rows.map(({ id }) => id);
	const scope = { organizationId, tediId: "tedi-1" };

	expect(
		ids(
			await listTediRuntimeEventsForRouter(db, {
				...scope,
				runId: "run-1",
				order: "asc",
			}),
		),
	).toEqual(["t1", "t2", "t3"]);
	expect(
		ids(
			await listTediConversationTranscriptRows(db, {
				...scope,
				conversationId: "chat",
				before: { createdAt: at(3), id: "t3" },
				limit: 5,
			}),
		),
	).toEqual(["t2"]);

	expect(
		ids(
			await listKernelRuntimeEvents(db, {
				organizationId,
				conversationId: "chat",
				order: "desc",
				limit: 2,
			}),
		),
	).toEqual(["k3", withdrawn]);
	expect(
		await listWithdrawnSteeringMessageIds(db, {
			organizationId,
			conversationId: "chat",
			messageIds: ["steer", "kept"],
		}),
	).toEqual(["steer"]);

	expect(ids(await listRunArtifacts(db, { organizationId }, "run-1"))).toEqual(
		expect.arrayContaining(["f1", "f2"]),
	);
	expect(await listRunArtifacts(db, { organizationId }, "run-beta")).toEqual(
		[],
	);
	expect(
		await getRunArtifact(db, { organizationId }, "run-1", "f2.json"),
	).toMatchObject({ id: "f2", contentInline: "{}" });

	const costs = await listOrgCallCostLedger(db, { organizationId, limit: 2 });
	expect(ids(costs)).toEqual(["c3", "c2"]);
	expect(
		ids(
			await listOrgCallCostLedger(db, {
				organizationId,
				limit: 2,
				cursor: { id: "c2", snapshotAt: costs[1]!.snapshotAt },
			}),
		),
	).toEqual(["c1"]);
	for (const [gatewayLogId, id] of [
		["log-c1", "q1"],
		["log-c2", "q2"],
	] as const)
		expect(
			(
				await getProviderCostEvidenceRelationships(db, {
					orgId: organizationId,
					executionId: null,
					billingReservationId: null,
					gatewayLogId,
				})
			).quarantineSnapshot,
		).toMatchObject({ id });

	expect(
		ids(
			await listKernelRequestEvents(db, {
				organizationId,
				ownerUserId: "user-1",
				id: "request-1",
			}),
		),
	).toEqual(["r1", "r2"]);
});

it("continues activity, freshness, governance and Home references in the archive, and says where it stopped", async () => {
	const organizationId = "org-alpha";
	const at = (time: string) => Date.parse(time) / 1000;
	const addRow = (
		sqlite: DatabaseSync,
		id: string,
		action: string,
		time: number,
		actorId: string,
		metadata: Record<string, string | number>,
	) =>
		sqlite
			.prepare(
				"INSERT INTO audit_events (id, organization_id, actor_id, actor_type, action, resource_type, resource_id, timestamp, metadata) VALUES (?, ?, ?, 'user', ?, 'tool', ?, ?, ?)",
			)
			.run(
				id,
				organizationId,
				actorId,
				action,
				id,
				time,
				JSON.stringify(metadata),
			);
	const app = { appId: "app-old", traceId: "child-1", durationMs: 5 };
	const { db, bucket } = await archiveSealedSources((sqlite, source) => {
		if (source === "source-one") {
			const day = at("2026-08-01T10:00:00Z");
			addRow(sqlite, "old", "mcp.tool.execute", day, "user-old", app);
			addRow(sqlite, "other", "os.read", day + 1, "user-old", app);
			addRow(
				sqlite,
				"config",
				"tedi.config_change",
				at("2026-07-01T00:00:00Z"),
				"user-old",
				{ field: "model" },
			);
			return;
		}
		const day = at("2026-08-02T23:59:59Z");
		addRow(sqlite, "failed", "mcp.tool.error", day, "user-old", app);
		// More rows of another app than one answer looks at.
		sqlite.exec("BEGIN");
		for (let i = 0; i <= 5000; i++)
			addRow(
				sqlite,
				`busy-${i}`,
				"mcp.tool.execute",
				at("2026-08-03T00:00:00Z") + i,
				"user-busy",
				{ appId: "app-busy" },
			);
		sqlite.exec("COMMIT");
	});
	const history = async (
		input: Omit<
			Parameters<typeof readAnalyticsAuditActivityHistory>[1],
			"organizationId"
		>,
	) => {
		const { rows, searchedSince } = await readAnalyticsAuditActivityHistory(
			db,
			{ organizationId, ...input },
		);
		return { tools: rows.map((row) => row.resourceId), searchedSince };
	};
	const window = {
		startSeconds: at("2026-08-01T00:00:00Z"),
		endSeconds: at("2026-08-02T23:59:59Z"),
	};
	expect(await history({ actorId: "user-old", limit: 10 })).toEqual({
		tools: ["failed", "old"],
		searchedSince: null,
	});
	expect(await history({ appId: "app-old", window, limit: 10 })).toEqual({
		tools: ["failed", "old"],
		searchedSince: null,
	});
	expect(await history({ appId: "app-old", limit: 10 })).toEqual({
		tools: [],
		searchedSince: "2026-08-03T00:00:01.000Z",
	});

	const freshness = (startSeconds: number, endSeconds: number) =>
		getAnalyticsAppFreshness(db, {
			organizationId,
			appId: "app-old",
			windowStartSeconds: startSeconds,
			windowEndSeconds: endSeconds,
		});
	expect(await freshness(window.startSeconds, window.endSeconds)).toMatchObject(
		{
			countsRow: {
				totalEvents: 3,
				toolExecutions: 1,
				codeExecutions: 0,
				toolErrors: 1,
			},
			latestRow: {
				resourceId: "failed",
				timestamp: window.endSeconds,
				durationMs: 5,
			},
		},
	);
	await expect(
		freshness(window.startSeconds, window.endSeconds + 86_400),
	).rejects.toThrow("too many archived audit events");

	expect(await listGovernanceAuditEvents(db, organizationId)).toEqual([
		expect.objectContaining({
			action: "tedi.config_change",
			metadata: { field: "model" },
		}),
	]);
	expect(await listGovernanceAuditEvents(db, "org-beta")).toEqual([]);
	expect(
		await listArchivedHomeRunAuditReferences(db, {
			organizationId,
			childRunIds: ["child-1"],
			from: new Date("2026-08-01T00:00:00Z"),
			to: new Date("2026-08-01T10:00:00Z"),
			limit: 5,
		}),
	).toEqual({ rows: [{ id: "old", traceId: "child-1" }], truncated: false });

	expect(await newestArchivedAuditTime(db, organizationId)).toBe(
		"2026-08-03T01:23:20.000Z",
	);
	expect(await newestArchivedAuditTime(db, "org-beta")).toBeNull();

	// A page the bound database fills opens no archive file.
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec(renderLogsDbSchema());
	sqlite.exec(
		"INSERT INTO log_partition VALUES ('current', 'active', '2026-11-26T00:00:00.000Z', NULL, '2026-11-26T00:00:00.000Z')",
	);
	addRow(
		sqlite,
		"new",
		"mcp.tool.execute",
		at("2026-12-01T00:00:00Z"),
		"user-old",
		app,
	);
	configureLogStore(
		db,
		{ LOGS_DB: createD1Facade(sqlite) },
		[createR2ParquetLogArchiveSource(bucket)],
		postgresClientView(db),
	);
	using get = vi.spyOn(bucket, "get");
	expect(await history({ actorId: "user-old", limit: 1 })).toEqual({
		tools: ["new"],
		searchedSince: null,
	});
	expect(get).not.toHaveBeenCalled();
	expect((await history({ actorId: "user-old", limit: 2 })).tools).toEqual([
		"new",
		"failed",
	]);
});

it("withholds quoted billing figures alike from the databases and the archive", async () => {
	const organizationId = "org-alpha";
	const path = "epochs/0/steps/x:verify/1/attempts/1/calls/run/1.json";
	const createdAt = "2026-09-01T00:01:00.000Z";
	const summary =
		"Wallet topped up to EUR 77.31. Proof: settled charge USD 0.4177 (4177 credits).\nTests pass.";
	const content = JSON.stringify({ result: { workItemId: "work", summary } });
	const { db, engine, bucket, snapshots } = await archiveSealedSources(
		(sqlite, source) => {
			if (source !== "source-one") return;
			sqlite
				.prepare(
					"INSERT INTO skill_run_artifacts (id, run_id, path, content_inline, sha256, created_at) VALUES ('file', 'run-1', ?, ?, 'digest', ?)",
				)
				.run(path, content, createdAt);
			sqlite
				.prepare(
					"INSERT INTO tedi_runtime_events (id, organization_id, tedi_id, kind, run_id, runtime_backend, payload, created_at) VALUES ('event', ?, 'tedi-1', 'tool.completed', 'run-1', 'custom', ?, ?)",
				)
				.run(
					organizationId,
					JSON.stringify({ result: summary, usage: { costUsd: 0.4177 } }),
					createdAt,
				);
		},
		{
			tables: ["skill_run_artifacts", "tedi_runtime_events"],
			runOwners: { "run-1": organizationId },
		},
	);
	await seedCoreOrganizations(db, organizationId);
	await seedCoreTedi(db, organizationId, "tedi-1");
	await seedUnchecked(
		engine,
		`INSERT INTO skill_runs (id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment, skill_revision)
		VALUES ('run-1', 'org-alpha', 'skill', 'tedi-1', 'workflow-1', 'production', 1)`,
	);
	// Lists of steps and calls read recent runs, which are still in Postgres.
	await db.insert(skillRunArtifacts).values({
		id: "recent",
		runId: "run-1",
		path: path.replace("1.json", "2.json"),
		contentInline: content,
		createdAt,
	});
	const sealed = new DatabaseSync(snapshots[0]!, { readOnly: true });
	onTestFinished(() => sealed.close());
	const main = postgresClientView(db);
	const read = async (userRole: string) => {
		const context = {
			authType: "user",
			user: { sub: userRole, roles: [userRole], permissions: [] },
			userRole,
			organizationId,
			db,
			headers: new Headers(),
			env: { ENVIRONMENT: "production" },
			url: new URL("https://api.test/rpc"),
			rateLimiter: { limit: async () => ({ success: true }) },
		} as unknown as BaseContext;
		const client = createRouterClient(
			{
				file: skillsGetRunArtifact,
				calls: skillsListWorkflowToolCalls,
				events: listEventsRoute,
			},
			{ context },
		);
		return {
			file: await client.file({ runId: "run-1", path }),
			calls: await client.calls({ runId: "run-1" }),
			events: await client.events({ tediId: "tedi-1", runId: "run-1" }),
		};
	};
	const answers = [];
	for (const [bindings, archives] of [
		[{ LOGS_DB_1: createD1Facade(sealed) }, []],
		[{}, [createR2ParquetLogArchiveSource(bucket)]],
	] as const) {
		configureLogStore(db, bindings, archives, main);
		const [admin, member, viewer] = [
			await read("admin"),
			await read("member"),
			await read("viewer"),
		];
		expect(admin.file).toMatchObject({ content, sha256: "digest" });
		for (const answer of [admin.events, admin.calls])
			expect(JSON.stringify(answer)).toContain("0.4177");
		expect(member.file.sha256).toBeNull();
		expect(member.events.events).toHaveLength(1);
		for (const answer of [member.file, member.calls, member.events]) {
			const text = JSON.stringify(answer);
			expect(text).toContain("[see /usage]");
			expect(text).toContain("Tests pass.");
		}
		expect(JSON.stringify(member)).not.toMatch(/77\.31|4177/);
		expect(viewer).toEqual(member);
		answers.push({ admin, member });
	}
	expect(answers[1]).toEqual(answers[0]);
	expect(
		sealed.prepare("SELECT content_inline FROM skill_run_artifacts").get(),
	).toEqual({ content_inline: content });
});

it("opens only the chunks a page, filter, range or exact ID needs", async () => {
	const organizationId = "org-alpha";
	// Three chunks per source and month, with the two sources' times interleaved.
	const { db, bucket, store, snapshots } = await archiveSealedSources(
		(sqlite, source) => {
			const shift = source === "source-one" ? 0 : 1;
			for (const month of ["2026-08", "2026-09"])
				sqlite.exec(`
					WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 10999)
					INSERT INTO audit_events (id, organization_id, actor_id, actor_type, action, resource_type, resource_id, timestamp)
					SELECT '${source}-${month}-' || printf('%05d', i), '${organizationId}',
						'actor-' || (i % 3), CASE i % 2 WHEN 0 THEN 'user' ELSE 'tedi' END,
						CASE WHEN i % 5 = 0 THEN 'tool.error' ELSE 'tool.execute' END, 'app',
						CASE WHEN i BETWEEN 700 AND 702 THEN 'rare' WHEN i % 7 = 0 THEN NULL ELSE 'app-' || (i % 4) END,
						unixepoch('${month}-01') + i * 60 + ${shift} FROM n`);
			sqlite.exec(`
				WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 10999)
				INSERT INTO external_agent_attributions (id, organization_id, principal_id, session_id, target_type, target_id, role, occurred_at)
				SELECT '${source}-' || i, '${organizationId}', CASE i WHEN 3 THEN '${source}' ELSE 'agent' END, 'session',
					'mcp_execution', '${source}-target-' || i, 'executor',
					strftime('%Y-%m-%dT%H:%M:%fZ', unixepoch('2026-09-01') + i * 60, 'unixepoch') FROM n`);
		},
	);
	const get = vi.spyOn(bucket, "get");
	const opened = () => {
		const count = get.mock.calls.filter(([key]) =>
			key.endsWith(".parquet"),
		).length;
		get.mockClear();
		return count;
	};
	const sources = snapshots.map(
		(snapshot) => new DatabaseSync(snapshot, { readOnly: true }),
	);
	onTestFinished(() => sources.forEach((sqlite) => sqlite.close()));
	const original = (where: string) =>
		sources
			.flatMap(
				(sqlite) =>
					sqlite
						.prepare(`SELECT id, timestamp FROM audit_events WHERE ${where}`)
						.all() as { id: string; timestamp: number }[],
			)
			.sort((a, b) => b.timestamp - a.timestamp || b.id.localeCompare(a.id))
			.map(({ id }) => id);
	const day = (date: string) => Date.parse(date) / 1000;

	// `reads` bounds the 12 archived audit chunks a query may open.
	for (const { filters, where, reads } of [
		{ filters: {}, where: "1", reads: 2 },
		{
			filters: { actorId: "actor-1", action: "tool.error" },
			where: "actor_id = 'actor-1' AND action = 'tool.error'",
			reads: 2,
		},
		{
			filters: { actorType: "tedi", resourceType: "app" } as const,
			where: "actor_type = 'tedi' AND resource_type = 'app'",
			reads: 2,
		},
		{
			filters: { resourceId: "rare" },
			where: "resource_id = 'rare'",
			reads: 4,
		},
		{ filters: { action: "absent" }, where: "0", reads: 0 },
		{
			// One partly covered chunk per source at each end of the range.
			filters: {
				startDate: "2026-08-02T00:00:00.000Z",
				endDate: "2026-09-01T00:00:00.000Z",
			},
			where: `timestamp BETWEEN ${day("2026-08-02")} AND ${day("2026-09-01")}`,
			reads: 6,
		},
		{
			// The next day's first row is one millisecond past the end.
			filters: { endDate: "2026-08-04T23:59:59.999Z" },
			where: `timestamp < ${day("2026-08-05")}`,
			reads: 4,
		},
	]) {
		const expected = original(where);
		get.mockClear();
		const page = await searchAuditEvents(db, {
			organizationId,
			...filters,
			limit: 50,
			offset: 3,
		});
		expect(page.total, where).toBe(expected.length);
		expect(
			page.data.map(({ id }) => id),
			where,
		).toEqual(expected.slice(3, 53));
		expect(opened(), where).toBeLessThanOrEqual(reads);
	}

	const all = original("1");
	const middle = all[30_000]!;
	const row = (await readAuditEventById(db, organizationId, middle))!;
	expect(row.id).toBe(middle);
	expect(opened()).toBe(1);
	const next = await searchAuditEvents(db, {
		organizationId,
		limit: 50,
		cursor: { timestamp: row.timestamp.toISOString(), id: row.id },
	});
	expect(next.data.map(({ id }) => id)).toEqual(all.slice(30_001, 30_051));
	expect(next.total).toBe(all.length);
	expect(opened()).toBeLessThanOrEqual(4);

	expect(
		(
			await getAuditEventsByResource(db, organizationId, "app", "rare", 100, [
				"tool.error",
			])
		).map(({ id }) => id),
	).toEqual(original("resource_id = 'rare' AND action = 'tool.error'"));
	expect(opened()).toBeLessThanOrEqual(4);
	expect(
		await readAuditEventById(db, organizationId, "absent"),
	).toBeUndefined();
	expect(opened()).toBe(0);

	expect(
		await readExternalAgentMcpAttributionBeforeWrite(
			db,
			{
				organizationId,
				targetType: "mcp_execution",
				targetId: "source-two-target-7",
				role: "executor",
				principalId: "agent",
			},
			"2026-09-01T00:07:00.000Z",
		),
	).toMatchObject({ id: "source-two-7" });
	expect(opened()).toBe(1);
	expect(
		(
			await listActiveBillingAgents(db, {
				organizationId,
				periodStart: "2026-09-01T00:00:00.000Z",
				periodEnd: "2026-10-01T00:00:00.000Z",
			})
		)
			.map(({ id, lastActivityAt }) => [id, lastActivityAt])
			.sort(),
	).toEqual([
		["agent", "2026-09-08T15:19:00.000Z"],
		["source-one", "2026-09-01T00:03:00.000Z"],
		["source-two", "2026-09-01T00:03:00.000Z"],
	]);
	// Two chunks for the busy agent, then the two that hold the single rows.
	expect(opened()).toBeLessThanOrEqual(5);

	// Losing or altering any published object fails each read that needs it,
	// also when only the chunk's catalog count would have entered the answer.
	const august = {
		organizationId,
		startDate: "2026-08-01T00:00:00.000Z",
		endDate: "2026-08-31T23:59:59.000Z",
		limit: 5,
	};
	const september = {
		...august,
		startDate: "2026-09-01T00:00:00.000Z",
		endDate: "2026-09-30T23:59:59.000Z",
	};
	const chunk = [...store.keys()].find(
		(key) =>
			key.includes("/audit_events/") && key.endsWith("2026-08-0.parquet"),
	)!;
	const catalog = [...store.keys()].find(
		(key) => key.includes("/2026-08/") && key.endsWith(".catalog.json"),
	)!;
	const oldest = original("1").at(-1)!;
	for (const key of [chunk, catalog]) {
		const intact = store.get(key)!;
		const damages: (() => unknown)[] = [
			() => bucket.put(key, "damaged"),
			...(key === chunk
				? [() => store.delete(key)]
				: [
						() =>
							bucket.put(
								key,
								new TextDecoder()
									.decode(intact.body)
									.replace(/"verifiedAt":"[^"]*"/, '"verifiedAt":""'),
							),
					]),
		];
		for (const damage of damages) {
			await damage();
			await expect(
				readAuditDailyExportPage(db, {
					...august,
					cursor: { timestamp: "2026-08-01T00:01:01.000Z", id: "~" },
				}),
			).rejects.toThrow();
			await expect(
				readAuditEventById(db, organizationId, oldest),
			).rejects.toThrow();
			expect((await searchAuditEvents(db, september)).total).toBe(22_000);
			store.set(key, intact);
		}
	}
	store.delete(chunk);
	// The first page never opens the lost chunk, but its total includes it.
	await expect(searchAuditEvents(db, august)).rejects.toThrow(
		`Log archive object is missing: ${chunk}`,
	);
	expect(await readAuditDailyExportPage(db, august)).toHaveLength(5);

	// A damaged ID index fails the lookup instead of reporting the row absent.
	const { objects } = await bucket.list();
	for (const { key } of objects)
		if (key.endsWith(".keys")) await bucket.put(key, "damaged");
	await expect(readAuditEventById(db, organizationId, middle)).rejects.toThrow(
		"Log archive keys do not match",
	);
}, 60_000);

async function createRetentionFixture() {
	const pg = await createTestPostgres();
	onTestFinished(() => pg.close());
	const { bucket, store } = createMemoryR2();
	await pg.engine.exec(`
		CREATE TABLE organizations (id text PRIMARY KEY);
		CREATE TABLE tedis (id text PRIMARY KEY, organization_id text NOT NULL);
		CREATE TABLE apps (id text PRIMARY KEY);
		CREATE TABLE items (id text PRIMARY KEY);
		INSERT INTO organizations (id) VALUES ('org-alpha'), ('org-beta');
	`);
	for (const table of [
		d1RetentionPolicies,
		auditDeliveryOutbox,
		auditMetadataRefs,
	]) {
		for (const ddl of pgTableDdl(table)) await pg.engine.exec(ddl);
	}
	for (const spec of [auditSpec, kernelSpec, cronSpec]) {
		for (const ddl of pgTableDdl(
			spec.table,
			retentionPartitionDdlOptions(spec),
		))
			await pg.engine.exec(ddl);
		await pg.engine.exec(retentionPartitionOfStatement(spec, "2026-06"));
		await pg.engine.exec(retentionPartitionOfStatement(spec, "2026-11"));
	}

	await pg.engine.exec(`
		INSERT INTO d1_retention_policies (table_name, mode, keep_days, max_rows_per_run)
		VALUES
			('audit_events', 'move_to_logs_db', 90, 5000),
			('kernel_runtime_events', 'move_to_logs_db', 14, 5000),
			('platform_cron_executions', 'move_to_logs_db', 90, 5000);

		INSERT INTO audit_metadata_refs (organization_id, ref, kind, value)
		VALUES ('org-alpha', 'a1', 'app', 'app-expanded-1');

		INSERT INTO audit_events (id, organization_id, actor_id, actor_type, action, resource_type, resource_id, metadata, timestamp)
		VALUES
			('audit-old-alpha', 'org-alpha', 'user-1', 'user', 'work.update', 'work_item', 'wi-1', '{"_r":{"a":"a1"},"note":"archived"}'::jsonb, '2026-06-15T10:00:00Z'),
			('audit-old-beta', 'org-beta', 'user-2', 'user', 'work.update', 'work_item', 'wi-2', '{"note":"beta"}'::jsonb, '2026-06-16T10:00:00Z'),
			('audit-live-alpha', 'org-alpha', 'user-1', 'user', 'work.update', 'work_item', 'wi-1', '{"note":"live"}'::jsonb, '2026-11-20T10:00:00Z');

		INSERT INTO kernel_runtime_events (id, organization_id, conversation_id, kind, created_at)
		VALUES
			('msg-A', 'org-alpha', 'conv-tied', 'message.received', '${tiedTimestamp}'),
			('msg-a', 'org-alpha', 'conv-tied', 'message.received', '${tiedTimestamp}'),
			('msg-z', 'org-alpha', 'conv-tied', 'message.received', '${tiedTimestamp}');

		INSERT INTO platform_cron_executions (id, schedule_id, cron, status, scheduled_at, started_at)
		VALUES
			('cron-old-running', 'sched-1', '* * * * *', 'running', '2026-06-05T00:00:00.000Z', '2026-06-05T00:00:01.000Z');
	`);

	const run = () =>
		runD1Retention({ db: pg.db, bucket, now: NOW, pagePauseMs: 0 });
	return { pg, bucket, store, run };
}

describe("Postgres retention to R2", () => {
	it("drops archived partitions, keeps guarded rows, and fails reads of altered or lost archives", async () => {
		const { pg, bucket, store, run } = await createRetentionFixture();
		await run();

		expect(
			(await listPgRetentionPartitions(pg.db, auditSpec)).map(
				({ month }) => month,
			),
		).toEqual(["2026-11", "2026-12", "2027-01"]);
		expect(
			(await listPgRetentionPartitions(pg.db, kernelSpec)).map(
				({ month }) => month,
			),
		).not.toContain("2026-06");
		expect(
			(await listPgRetentionPartitions(pg.db, cronSpec)).map(
				({ month }) => month,
			),
		).toContain("2026-06");

		const archivePrefix =
			"pg-archive/v1/audit_events/org-alpha/2026-06/audit_events_2026_06";
		const parquetKey = `${archivePrefix}.parquet`;
		expect(store.has(`${archivePrefix}.receipt.json`)).toBe(true);
		const { columns, rows } = decodeParquet(store.get(parquetKey)!.body);

		const archive = createR2ParquetLogArchiveSource(bucket);
		configureLogStore(pg.db, {}, [archive], postgresClientView(pg.db));
		const tiedPage = {
			organizationId: "org-alpha",
			conversationId: "conv-tied",
			order: "desc" as const,
			limit: 2,
		};
		const first = await listKernelRuntimeEvents(pg.db, tiedPage);
		expect(first.map(({ id }) => id)).toEqual(["msg-z", "msg-a"]);
		const next = await listKernelRuntimeEvents(pg.db, {
			...tiedPage,
			createdBefore: tiedTimestamp,
			createdBeforeId: first.at(-1)!.id,
		});
		expect(next.map(({ id }) => id)).toEqual(["msg-A"]);

		const readAudit = (organizationId: string) =>
			searchAuditEvents(pg.db, { organizationId, limit: 10 });
		const alpha = await readAudit("org-alpha");
		expect(alpha.data.map(({ id }) => id)).toEqual([
			"audit-live-alpha",
			"audit-old-alpha",
		]);
		expect(alpha.data[1]!.metadata).toEqual({
			appId: "app-expanded-1",
			note: "archived",
		});
		expect((await readAudit("org-beta")).data.map(({ id }) => id)).toEqual([
			"audit-old-beta",
		]);

		// Replace the object with readable Parquet while leaving its receipt intact.
		await bucket.put(
			parquetKey,
			encodeParquet(columns, rows, { replaced: "true" }),
		);
		await expect(readAudit("org-alpha")).rejects.toThrow(
			`Log archive object does not match its checksum: ${parquetKey}`,
		);
		store.delete(parquetKey);
		await expect(readAudit("org-alpha")).rejects.toThrow(
			`Log archive object is missing: ${parquetKey}`,
		);
		expect((await readAudit("org-beta")).total).toBe(1);
	});

	it.each([
		[
			"the row cap is exceeded",
			{
				stoppedBy: "row_cap",
				problem: "partition_exceeds_remaining_row_budget",
			},
			"UPDATE d1_retention_policies SET max_rows_per_run = 1 WHERE table_name = 'audit_events'",
		],
		[
			"the byte cap is exceeded",
			{
				stoppedBy: "skipped",
				problem: "partition_exceeds_archive_byte_budget",
			},
			"UPDATE audit_events_2026_06 SET metadata = jsonb_build_object('body', repeat('a', 8500000)) WHERE id = 'audit-old-beta'",
		],
		[
			"R2 rejects the write",
			{ stoppedBy: "error", error: "simulated R2 write failure" },
			null,
		],
	])(
		"keeps the expired rows without publishing an archive when %s",
		async (_reason, expectedStop, sql) => {
			const { pg, bucket, store, run } = await createRetentionFixture();
			if (sql) await pg.engine.exec(sql);
			else
				vi.spyOn(bucket, "put").mockRejectedValue(
					new Error("simulated R2 write failure"),
				);

			const { tables } = await run();
			expect(
				tables.find(({ tableName }) => tableName === "audit_events"),
			).toMatchObject(expectedStop);

			expect(
				[...store.keys()].filter((key) =>
					key.startsWith("pg-archive/v1/audit_events/"),
				),
			).toEqual([]);
			const { rows } = await pg.engine.query(
				"SELECT id FROM audit_events WHERE timestamp < '2026-07-01' ORDER BY id",
			);
			expect(rows).toEqual([
				{ id: "audit-old-alpha" },
				{ id: "audit-old-beta" },
			]);
		},
	);
});
