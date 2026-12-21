import { withCoreStore } from "@tedix/db/core-store/scope";
import { expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import {
	dispatchTediMemoryReflection,
	reflectOnQuietConversations,
} from "./tedi-memory-reflection";

vi.mock("@tedix/db/queries/memory-graph/hybrid-recall", () => ({
	pruneExpiredFactRecall: vi.fn().mockResolvedValue(1),
}));

const listEvents = vi.hoisted(() => vi.fn());
vi.mock("@tedix/db/queries/tedi-runtime-events", () => ({
	listTediRuntimeEventsForRouter: listEvents,
}));

const NOW = Date.parse("2026-12-16T12:00:00Z");
const TICK_MS = 10 * 60_000;

const tediIds = (prefix: string, count: number) =>
	Array.from(
		{ length: count },
		(_, index) => `${prefix}-${String(index).padStart(3, "0")}`,
	);

type Core = Awaited<ReturnType<typeof migratedCoreFixture>>;

/** Busier tedis with reflection off, plus quieter enabled ones; returns the enabled ids. */
async function seedTedis(enabled: number, off: number) {
	const core = await migratedCoreFixture();
	await seedCoreOrganizations(core.db, "org");
	const insert = (
		id: string,
		lastActivityAt: string,
		overrides: string | null,
	) =>
		core.engine.query(
			"INSERT INTO tedis(id, organization_id, name, slug, status, last_activity_at, runtime_overrides) VALUES ($1, 'org', $1, $1, 'active', $2, $3)",
			[id, lastActivityAt, overrides],
		);
	for (const [index, id] of tediIds("off", off).entries())
		await insert(
			id,
			new Date(NOW - index).toISOString(),
			'{"memoryReflection":false}',
		);
	const on = tediIds("on", enabled);
	for (const [index, id] of on.entries())
		await insert(
			id,
			new Date(NOW - 40 * 60_000).toISOString(),
			index % 2 ? '{"memoryReflection":true}' : null,
		);
	return { core, on };
}

async function reflectOnTick(core: Core, tick: number) {
	listEvents.mockReset();
	listEvents.mockResolvedValue([]);
	const counts = await reflectOnQuietConversations({
		db: core.db,
		env: {} as never,
		send: vi.fn(),
		now: NOW + tick * TICK_MS,
	});
	return {
		counts,
		ids: listEvents.mock.calls.map(([, input]) => input.tediId as string),
	};
}

it("reflects on every enabled tedi in one tick when busier tedis have reflection off", async () => {
	const { core, on } = await seedTedis(40, 10);
	const { counts, ids } = await reflectOnTick(core, 0);
	expect(counts).toEqual({ tedis: 40, turns: 0, deduplicated: 0, failed: 0 });
	expect(ids.toSorted()).toEqual(on);
});

it("rotates through more enabled tedis than one tick holds", async () => {
	const { core, on } = await seedTedis(100, 10);
	const seen = new Set<string>();
	for (const tick of [0, 1, 2]) {
		const { ids } = await reflectOnTick(core, tick);
		expect(new Set(ids).size).toBe(40);
		for (const id of ids) seen.add(id);
	}
	expect([...seen].toSorted()).toEqual(on);
});

it("continues nightly reflection across pages after a create failure and counts existing instances on retry", async () => {
	const core = await migratedCoreFixture();
	const insert = (id: string, name: string, slug: string, metadata: string) =>
		core.engine.query(
			"INSERT INTO organizations(id, name, slug, metadata) VALUES ($1, $2, $3, $4)",
			[id, name, slug, metadata],
		);
	const activeIds = Array.from({ length: 51 }, (_, index) => `org-${index}`);
	for (const id of activeIds) await insert(id, id, id, "{}");
	await insert(
		"org-retired",
		"Retired",
		"retired",
		JSON.stringify({ retiredAt: "2026-10-25T00:00:00Z" }),
	);

	const runId = "nightly-run";
	const created = new Set<string>();
	const create = vi
		.fn(async ({ id }: { id: string }) => {
			if (created.has(id)) {
				throw new Error(
					"Workflow instance already exists (instance.already_exists)",
				);
			}
			created.add(id);
			return { id };
		})
		.mockRejectedValueOnce(new Error("Workflow service unavailable"));
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: core.url,
		TEDIX_FLEET_AUTHORITY_MODE: "co-located",
		MEMORY_REFLECTION_WORKFLOW: { create },
	} as unknown as CloudflareEnv;
	const scheduledTime = Date.parse("2026-10-26T04:10:00Z");
	const dispatch = () =>
		withCoreStore(env, () =>
			dispatchTediMemoryReflection(env, scheduledTime, runId),
		);
	const counts = await dispatch();

	expect(counts).toEqual({
		recallRowsPruned: activeIds.length,
		organizationsDispatched: activeIds.length - 1,
		workflowsDispatched: activeIds.length - 1,
		workflowDispatchFailed: 1,
	});
	expect(create.mock.calls.map(([options]) => options)).toEqual(
		expect.arrayContaining(
			activeIds.map((id) => ({
				id: `reflection-${id}-${runId}`,
				params: { organizationId: id, scope: "full" },
			})),
		),
	);
	expect(create).toHaveBeenCalledTimes(activeIds.length);

	const retryCounts = await dispatch();
	expect(retryCounts).toEqual({
		recallRowsPruned: activeIds.length,
		organizationsDispatched: activeIds.length,
		workflowsDispatched: activeIds.length,
		workflowDispatchFailed: 0,
	});
	expect(created.size).toBe(activeIds.length);
});
