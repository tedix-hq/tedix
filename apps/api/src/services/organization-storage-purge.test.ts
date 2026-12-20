import { DatabaseSync } from "node:sqlite";
import { env } from "cloudflare:workers";
import { expect, it, vi, onTestFinished } from "vite-plus/test";
import { configureLogStore } from "@tedix/db/log-stores";
import { postgresClientView } from "@tedix/db/core-store/client";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { createDbQueryClient } from "@tedix/db/query-client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import * as ledgerSchema from "@tedix/db/schema/deletion-inventory";
import { readOrganizationStorageReceipts } from "@tedix/db/queries/deletion-inventory/receipts";
import {
	assertOrganizationStorageDrained,
	beginOrganizationStorageDeletion,
	withOrganizationStorageWrite,
} from "@tedix/db/queries/deletion-inventory/storage-fence";
import {
	readIdentityRoutingValue,
	configureIdentityRoutingCache,
} from "@tedix/db/identity-routing-cache";
import { migratedCoreFixture } from "../../test/core-postgres";
import { projectCanonicalMemory } from "../integrations/cloudflare/agent-memory";
import { fencedOrganizationBucket } from "./organization-storage-write";
import { purgeOrganizationStorage } from "./organization-storage-purge";
import { renderLogsDbSchema } from "../../../../packages/db/scripts/logs-db-schema";
import type { BaseContext } from "../rpc/orpc";

vi.mock("./deletion-inventory", async (original) => ({
	...(await original<typeof import("./deletion-inventory")>()),
	deleteOrganizationWorkspaceDocuments: vi.fn(async () => {}),
}));
// Reach the storage fence; the inference gate reads core policy this fixture lacks.
vi.mock("./managed-agent-memory-admission", () => ({
	admitManagedAgentMemoryInference: vi.fn(async () => ({
		executionId: "purge-test-execution",
	})),
	settleManagedAgentMemoryInference: vi.fn(async () => {}),
}));

async function fixture() {
	const { db, engine, url } = await migratedCoreFixture();
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('purge-org', 'Purge', 'purge');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES ('tedi', 'purge-org', 'Owner', 'owner');
		INSERT INTO skill_entries (id, organization_id, title, slug, content) VALUES ('skill', 'purge-org', 'Example', 'example', '');
		INSERT INTO skill_runs (id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment)
			VALUES ('owned-run', 'purge-org', 'skill', 'tedi', 'workflow', 'production');
		INSERT INTO auth_context_cache_state (id, version) VALUES (2, 'active')
			ON CONFLICT (id) DO UPDATE SET version = excluded.version;
	`);
	const platform = new DatabaseSync(":memory:");
	const logs = new DatabaseSync(":memory:");
	platform.exec(
		schemaDdl(
			ledgerSchema.deletionInventorySources,
			ledgerSchema.workspaceDeletionReceipts,
			ledgerSchema.organizationStorageDeletions,
			ledgerSchema.organizationStorageWrites,
			ledgerSchema.organizationStorageReceipts,
			ledgerSchema.identityRoutingCacheKeys,
		),
	);
	logs.exec(renderLogsDbSchema());
	logs.exec(
		"INSERT INTO skill_run_artifacts (id, run_id, path) VALUES ('owned-artifact', 'owned-run', 'result'), ('other-artifact', 'other-run', 'result')",
	);
	logs.exec(
		"INSERT INTO log_partition VALUES ('logs-one', 'active', '2026-01-01', NULL, '2026-01-01')",
	);
	logs.exec(
		"INSERT INTO audit_events (id, organization_id, actor_id, actor_type, action, resource_type, timestamp) VALUES ('owned', 'purge-org', 'actor', 'user', 'test', 'test', 1), ('other', 'other-org', 'actor', 'user', 'test', 'test', 1)",
	);
	logs.exec(
		"INSERT INTO work_attempt_steps (id, org_id, work_item_id, attempt_id, seq, at, kind, text) VALUES ('owned-step', 'purge-org', 'owned-work', 'owned-attempt', 0, 1, 'message', 'test'), ('other-step', 'other-org', 'other-work', 'other-attempt', 0, 1, 'message', 'test')",
	);
	const DB = createD1Facade(platform);
	const ledger = createDbQueryClient(DB);
	configureLogStore(
		db,
		{ LOGS_DB: createD1Facade(logs) },
		[],
		postgresClientView(db),
	);
	const previous = env.DB;
	Object.assign(env, { DB });
	onTestFinished(() => {
		Object.assign(env, { DB: previous });
		platform.close();
		logs.close();
		vi.useRealTimers();
	});
	const objects = new Map<string, string>([
		["os-output-revisions/v1/purge-org/one", "private"],
		["os-output-revisions/v1/purge-org/two", "private"],
		["os-output-revisions/v1/other-org/one", "keep"],
	]);
	const bucket = {
		list: vi.fn(async ({ prefix }: { prefix: string }) => ({
			objects: [...objects.keys()]
				.filter((key) => key.startsWith(prefix))
				.slice(0, 1)
				.map((key) => ({ key })),
		})),
		delete: vi.fn(async (keys: string[]) => {
			for (const key of keys) objects.delete(key);
		}),
		put: vi.fn(async () => ({})),
	};
	const entries = new Map<string, string>();
	const kv = {
		get: vi.fn(async (key: string) => entries.get(key) ?? null),
		put: vi.fn(async (key: string, value: string) => {
			entries.set(key, value);
		}),
		delete: vi.fn(async (key: string) => {
			entries.delete(key);
		}),
	};
	const memory = { getProfile: vi.fn(), deleteProfile: vi.fn(async () => {}) };
	const context = {
		db,
		env: {
			CORE_STORE: "postgres",
			CORE_DATABASE_URL: url,
			DB,
			R2_BUCKET: bucket,
			TEDI_R2_BUCKET: bucket,
			IDENTITY_ROUTING_KV: kv,
			AGENT_MEMORY: memory,
		},
	} as unknown as BaseContext;
	// Fence-check copies hold only a timestamp and expire before the purge's grace ends.
	const cacheEntries = () =>
		[...entries.keys()].filter((key) => key.startsWith("identity-routing:"));
	return {
		db,
		ledger,
		platform,
		logs,
		bucket,
		objects,
		kv,
		cacheEntries,
		memory,
		purge: () =>
			withCoreStore(context.env, () =>
				purgeOrganizationStorage(context, "purge-org"),
			),
	};
}

it("keeps receipts across cleanup failures, fences four stores and preserves another tenant", async () => {
	const f = await fixture();
	vi.useFakeTimers({ toFake: ["Date"] });
	configureIdentityRoutingCache(f.db, f.kv, f.ledger);
	await readIdentityRoutingValue(
		f.db,
		["organization-id", "purge-org"],
		async () => ({ id: "purge-org" }),
	);
	expect(f.cacheEntries()).toHaveLength(1);
	await expect(f.purge()).rejects.toThrow(
		"admitted organization storage writes",
	);
	expect(f.memory.deleteProfile).not.toHaveBeenCalled();
	// The fill's admission check stays valid in this isolate for two hours.
	await expect(
		fencedOrganizationBucket(f.bucket, "purge-org").put(),
	).resolves.toEqual({});
	vi.setSystemTime(Date.now() + 7_201_000);
	await expect(
		projectCanonicalMemory(
			f.memory as unknown as AgentMemoryNamespace,
			"org-purge-org",
			{
				orgId: "purge-org",
				factId: "fact",
				content: "late",
				confidence: 1,
				factType: "fact",
			},
		),
	).rejects.toThrow("purged");
	expect(f.memory.getProfile).not.toHaveBeenCalled();
	await expect(
		fencedOrganizationBucket(f.bucket, "purge-org").put(),
	).rejects.toThrow("purged");
	expect(f.bucket.put).toHaveBeenCalledOnce();
	expect(() =>
		f.logs.exec(
			"INSERT INTO audit_events (id, organization_id, actor_id, actor_type, action, resource_type, timestamp) VALUES ('late', 'purge-org', 'actor', 'user', 'test', 'test', 1)",
		),
	).toThrow("purged");
	expect(() =>
		f.logs.exec(
			"UPDATE audit_events SET organization_id = 'purge-org' WHERE id = 'other'",
		),
	).toThrow("purged");
	expect(() =>
		f.logs.exec(
			"INSERT INTO skill_run_artifacts (id, run_id, path) VALUES ('late-artifact', 'owned-run', 'late')",
		),
	).toThrow("purged");
	const puts = f.kv.put.mock.calls.length;
	await readIdentityRoutingValue(
		f.db,
		["organization-id", "purge-org"],
		async () => ({ id: "purge-org", changed: true }),
	);
	expect(f.kv.put).toHaveBeenCalledTimes(puts);
	vi.setSystemTime(Date.now() + 120_000);
	f.bucket.delete.mockRejectedValueOnce(new Error("R2 unavailable"));
	await expect(f.purge()).rejects.toThrow("R2 unavailable");
	expect(
		(await readOrganizationStorageReceipts(f.ledger, "purge-org")).some(
			(row) => row.source === "kv",
		),
	).toBe(true);
	const result = await f.purge();
	expect(new Set(result.receipts.map((row) => row.source))).toEqual(
		new Set(["agent-memory", "r2", "logs-db", "kv"]),
	);
	expect(f.memory.deleteProfile.mock.calls.sort()).toEqual([
		["org-purge-org"],
		["org-purge-org-tedi-tedi"],
	]);
	expect(f.cacheEntries()).toEqual([]);
	expect([...f.objects.keys()]).toEqual([
		"os-output-revisions/v1/other-org/one",
	]);
	expect(f.logs.prepare("SELECT id FROM audit_events").all()).toEqual([
		{ id: "other" },
	]);
	expect(f.logs.prepare("SELECT id FROM skill_run_artifacts").all()).toEqual([
		{ id: "other-artifact" },
	]);
	expect(f.logs.prepare("SELECT id FROM work_attempt_steps").all()).toEqual([
		{ id: "other-step" },
	]);
	expect(() =>
		f.logs.exec(
			"INSERT INTO work_attempt_steps (id, org_id, work_item_id, attempt_id, seq, at, kind, text) VALUES ('late-step', 'purge-org', 'owned-work', 'owned-attempt', 0, 1, 'message', 'test')",
		),
	).toThrow("purged");
	await expect(
		withOrganizationStorageWrite(
			f.ledger,
			"other-org",
			"r2",
			async () => "allowed",
		),
	).resolves.toBe("allowed");
});

it("makes the purge wait for an admitted write that outlives the fast path", async () => {
	const f = await fixture();
	vi.useFakeTimers();
	let finish!: () => void;
	const pending = withOrganizationStorageWrite(
		f.ledger,
		"purge-org",
		"r2",
		() =>
			new Promise<void>((resolve) => {
				finish = resolve;
			}),
	);
	await vi.advanceTimersByTimeAsync(29_000);
	expect(
		f.platform.prepare("SELECT id FROM organization_storage_writes").all(),
	).toEqual([]);
	await vi.advanceTimersByTimeAsync(1_000);
	await beginOrganizationStorageDeletion(f.ledger, "purge-org");
	await expect(
		assertOrganizationStorageDrained(f.ledger, "purge-org"),
	).rejects.toThrow("in flight");
	finish();
	await pending;
	await expect(
		assertOrganizationStorageDrained(f.ledger, "purge-org"),
	).resolves.toBeUndefined();
});
