/**
 * Counts what each tedi's two stores hold. The workspace service opens a tedi
 * under its EU jurisdiction, which is a different object from the one of the
 * same name that everything else opens. Reads only; returns counts, never
 * record ids or content.
 */
import {
	durableObjectIdFromName,
	durableObjectStubByName,
} from "@tedix/worker-kit/durable-objects";
import * as z from "zod";
import { BROWSER_TAKEOVER_GATE_KEY } from "./browser-takeover-gate";
import { readAdminSchedules } from "./request-admin-schedules";
import type { RuntimeRequestHost } from "./runtime-request-host";
import { releaseOnExit } from "./rpc-lifetime";
import { refuseFleetOperatorRequest } from "./session-store-upgrade";

export const WORKSPACE_STORE_CENSUS_PATH =
	"/__internal/session-store/workspace-census";

/** Where the workspace service's own setting puts the tedis it opens. */
const WORKSPACE_STORE_ADDRESS = { DO_JURISDICTION: "eu" };

const OPEN_CONCURRENCY = 10;
const OPEN_TIMEOUT_MS = 6_000;
const KEY_PAGE = 128;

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

export async function readStoreInventory(
	host: Pick<RuntimeRequestHost, "ctx" | "listSchedules">,
): Promise<StoreInventory> {
	const { storage } = host.ctx;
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

	const keys = new Map<string, number>();
	let openHandoffs = 0;
	let openApprovals = 0;
	let replayKeys = 0;
	let startAfter: string | undefined;
	for (;;) {
		const page = await storage.list({
			startAfter,
			limit: KEY_PAGE,
			noCache: true,
		});
		for (const [key, value] of page) {
			startAfter = key;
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
		}
		if (page.size < KEY_PAGE) break;
	}
	if (tables.has("cm_executions"))
		openApprovals += Number(
			storage.sql
				.exec<{ n: number }>(
					"SELECT count(*) AS n FROM cm_executions WHERE status = 'parked' AND approval_request_id IS NOT NULL",
				)
				.one().n,
		);

	let pendingReminders = 0;
	let personSchedules = 0;
	let templateSchedules = 0;
	let maintenanceSchedules = 0;
	for (const schedule of await readAdminSchedules(host)) {
		if (schedule.callback !== "onCronFire") maintenanceSchedules++;
		else if (
			schedule.guestReminder ||
			schedule.sessionTarget?.startsWith("workspace-reminder:") ||
			schedule.name?.startsWith("chat-reminder-")
		)
			pendingReminders++;
		else if (schedule.source === "template") templateSchedules++;
		else personSchedules++;
	}

	const listed = (counts: Map<string, number>) =>
		[...counts].slice(0, 200).map(([name, n]) => `${name}=${n}`);
	return {
		pendingReminders,
		personSchedules,
		templateSchedules,
		maintenanceSchedules,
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
	const live = [...new Set(input.data.live)];
	const liveNames = new Set(live);
	// Opening an absent object would create it, so only stored ones are opened.
	const withWorkspaceStore = live.filter((name) =>
		has(WORKSPACE_STORE_ADDRESS, name),
	);
	const targets = withWorkspaceStore.flatMap((name) => [
		{ name, store: "workspace", address: WORKSPACE_STORE_ADDRESS as unknown },
		...(has(env, name)
			? [{ name, store: "other", address: env as unknown }]
			: []),
	]);
	const read = async ({ name, address }: (typeof targets)[number]) => {
		const stub = durableObjectStubByName(env.TEDI_AGENT, address, name);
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
	const rows: Record<string, unknown>[] = [];
	let unavailable = 0;
	for (let at = 0; at < targets.length; at += OPEN_CONCURRENCY)
		rows.push(
			...(await Promise.all(
				targets.slice(at, at + OPEN_CONCURRENCY).map(async (target) => {
					const inventory = await read(target);
					if (!inventory) unavailable++;
					return {
						tediId: input.data.owners[target.name]?.tediId ?? null,
						store: target.store,
						readable: !!inventory,
						...inventory,
					};
				}),
			)),
		);
	return Response.json({
		ok: true,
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
