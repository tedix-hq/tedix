/**
 * Counts what each tedi's workspace-chat store holds. The workspace service
 * opens a tedi under its EU jurisdiction, which is a different object from the
 * one of the same name that everything else opens. Reads only; returns counts,
 * never record ids or content.
 */
import {
	durableObjectIdFromName,
	durableObjectStubByName,
} from "@tedix/worker-kit/durable-objects";
import * as z from "zod";
import { BROWSER_TAKEOVER_GATE_KEY } from "./browser-takeover-gate";
import type { CronFirePayload } from "./cron-schedule";
import {
	EDITABLE_CRON_CALLBACK,
	EDITABLE_CRON_PREFIX,
	type EditableCronJob,
} from "./editable-cron-jobs";
import { releaseOnExit } from "./rpc-lifetime";
import { refuseFleetOperatorRequest } from "./session-store-upgrade";

export const WORKSPACE_STORE_CENSUS_PATH =
	"/__internal/session-store/workspace-census";

/** Where the workspace service's own setting puts the tedis it opens. */
const WORKSPACE_STORE_ADDRESS = { DO_JURISDICTION: "eu" };

const OPEN_TIMEOUT_MS = 9_000;
/** Stores per call, read together, so one call answers within a tool's 15 s. */
const STORE_PAGE = 8;

const LEARNED_TABLES = [
	"brain_digest",
	"compiled_directives",
	"crystallization_obs_buffer",
	"crystallization_patterns",
	"rationale_open_records",
	"skill_guidance",
];

export interface StoreInventory {
	pendingReminders: number;
	personSchedules: number;
	templateSchedules: number;
	maintenanceSchedules: number;
	learnedNotes: number;
	openHandoffs: number;
	openApprovals: number;
	toolReplayRecords: number;
	/** `table=rows`, for every table in the object. */
	tables: string[];
	/** `first key segment=keys`, for every stored key. */
	keys: string[];
}

/** A key's family. A segment that could be an id is reported as `other`. */
function keyFamily(key: string): string {
	const head = key.split(/[:/]/, 1)[0]!;
	return /^[a-z][a-z0-9_.-]{0,40}$/i.test(head) && !/\d{3}/.test(head)
		? head
		: "other";
}

export function readStoreInventory(
	storage: Pick<DurableObjectStorage, "sql" | "kv">,
): StoreInventory {
	const tables = new Map<string, number>();
	for (const { name } of storage.sql
		.exec<{ name: string }>(
			// Cloudflare refuses reads of its own `_cf_` tables.
			"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY name",
		)
		.toArray())
		tables.set(
			name,
			Number(
				storage.sql
					.exec<{ n: number }>(
						`SELECT count(*) AS n FROM "${name.replaceAll('"', '""')}"`,
					)
					.one().n,
			),
		);

	const schedules = {
		pendingReminders: 0,
		personSchedules: 0,
		templateSchedules: 0,
		maintenanceSchedules: 0,
	};
	const countSchedule = (callback: string, payload: unknown) => {
		const job = (payload ?? {}) as Partial<CronFirePayload>;
		if (callback !== "onCronFire") schedules.maintenanceSchedules++;
		else if (
			job.guestReminder ||
			job.sessionKey?.startsWith("workspace-reminder:") ||
			job.name?.startsWith("chat-reminder-")
		)
			schedules.pendingReminders++;
		else if (job.source === "template") schedules.templateSchedules++;
		else schedules.personSchedules++;
	};

	const keys = new Map<string, number>();
	let openHandoffs = 0;
	let openApprovals = 0;
	let replayKeys = 0;
	const editable = new Set<string>();
	// The synchronous cursor reads one value at a time, so memory stays flat
	// however large the store is.
	for (const [key, value] of storage.kv.list()) {
		const family = keyFamily(key);
		keys.set(family, (keys.get(family) ?? 0) + 1);
		if (key.startsWith(BROWSER_TAKEOVER_GATE_KEY)) openHandoffs++;
		if (
			key.startsWith("pi-tool-approval:") &&
			(value as { status?: unknown } | null)?.status === "pending"
		)
			openApprovals++;
		if (
			family === "action-receipts" ||
			family === "ledger-open-call" ||
			family === "cm_execution_replay_grants"
		)
			replayKeys++;
		if (key.startsWith(EDITABLE_CRON_PREFIX)) {
			const job = value as EditableCronJob;
			editable.add(job.id);
			countSchedule("onCronFire", job.payload);
		}
	}
	if (tables.has("cf_agents_schedules"))
		// Iterated, never collected: a runaway schedule table must not fill memory.
		for (const row of storage.sql.exec<{
			id: string;
			callback: string;
			payload: string | null;
		}>("SELECT id, callback, payload FROM cf_agents_schedules")) {
			if (row.callback === EDITABLE_CRON_CALLBACK || editable.has(row.id))
				continue;
			countSchedule(row.callback, row.payload && JSON.parse(row.payload));
		}
	if (tables.has("cm_executions"))
		openApprovals += Number(
			storage.sql
				.exec<{ n: number }>(
					"SELECT count(*) AS n FROM cm_executions WHERE status = 'parked' AND approval_request_id IS NOT NULL",
				)
				.one().n,
		);

	const listed = (counts: Map<string, number>) =>
		[...counts].slice(0, 200).map(([name, n]) => `${name}=${n}`);
	return {
		...schedules,
		learnedNotes: LEARNED_TABLES.reduce(
			(total, table) => total + (tables.get(table) ?? 0),
			0,
		),
		openHandoffs,
		openApprovals,
		toolReplayRecords: replayKeys + (tables.get("cm_executions") ?? 0),
		tables: listed(tables),
		keys: listed(keys),
	};
}

const WorkspaceCensusInput = z.object({
	storedIds: z.array(z.string().min(1)).max(10_000),
	/** Current object names of tedis that are not retired. */
	live: z.array(z.string().min(1)).max(5_000),
	/** Current and earlier names of every other tedi. Never opened. */
	other: z.array(z.string().min(1)).max(30_000),
	owners: z.record(z.string(), z.object({ tediId: z.string() })),
	offset: z.int().nonnegative().default(0),
});

export async function handleWorkspaceStoreCensus(
	request: Request,
	env: Cloudflare.Env,
): Promise<Response> {
	const refused = await refuseFleetOperatorRequest(request, env);
	if (refused) return refused;
	const input = WorkspaceCensusInput.safeParse(
		await request.json().catch(() => null),
	);
	if (!input.success)
		return Response.json(
			{ ok: false, error: "Invalid census input" },
			{ status: 400 },
		);
	const stored = new Set(input.data.storedIds);
	const has = (address: unknown, name: string) =>
		stored.has(
			durableObjectIdFromName(env.TEDI_AGENT, address, name).toString(),
		);
	const live = [...new Set(input.data.live)].sort();
	const liveNames = new Set(live);
	// Opening an absent object would create it, so only stored ones are opened.
	const withWorkspaceStore = live.filter((name) =>
		has(WORKSPACE_STORE_ADDRESS, name),
	);
	const read = async (name: string) => {
		const stub = durableObjectStubByName(
			env.TEDI_AGENT,
			WORKSPACE_STORE_ADDRESS,
			name,
		);
		using _stub = releaseOnExit(stub);
		try {
			return await Promise.race([
				stub.readStoreInventory(),
				new Promise<null>((resolve) =>
					setTimeout(() => resolve(null), OPEN_TIMEOUT_MS),
				),
			]);
		} catch (error) {
			console.warn(
				JSON.stringify({
					signal: "session_store.workspace_census_read_failed",
					error: error instanceof Error ? error.name : "unknown",
				}),
			);
			return null;
		}
	};
	const { offset } = input.data;
	const targets = withWorkspaceStore.slice(offset, offset + STORE_PAGE);
	let unavailable = 0;
	const rows = await Promise.all(
		targets.map(async (name) => {
			const inventory = await read(name);
			if (!inventory) unavailable++;
			return {
				tediId: input.data.owners[name]?.tediId ?? null,
				store: "workspace",
				readable: !!inventory,
				...inventory,
			};
		}),
	);
	const next = offset + targets.length;
	return Response.json({
		ok: true,
		nextOffset: next < withWorkspaceStore.length ? next : null,
		summary: {
			liveTedis: live.length,
			liveTedisWithWorkspaceStore: withWorkspaceStore.length,
			// Retired tedis' and former names' workspace stores: counted, not read.
			otherWorkspaceStores: new Set(
				input.data.other.filter(
					(name) => !liveNames.has(name) && has(WORKSPACE_STORE_ADDRESS, name),
				),
			).size,
			unavailable,
		},
		rows,
	});
}
