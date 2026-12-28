import type { Machine } from "@tedix/api-contract/schemas/machines";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { MACHINE_ONLINE_WINDOW_MS } from "@tedix/api-contract/schemas/machine-constants";
import {
	MACHINE_STORED_TOOL_NAMES,
	type StoredMachineToolName,
} from "@tedix/api-contract/schemas/machine-tool-names";
import type { DbQueryClient } from "../../query-client";
import {
	dispatcherHealthReports,
	machineToolPolls,
} from "../../schema-pg/tables/external-agents";

export interface ListMachinesResult {
	desktopRoutes?: Machine["desktopRoutes"];
	machineName: string;
	executors: string[];
	lastSeenAt: string;
	cliVersion: string | null;
	machineTools: StoredMachineToolName[];
	online: boolean;
}

const KNOWN_TOOLS = new Set<string>(MACHINE_STORED_TOOL_NAMES);

/**
 * Machines of exactly one organization, grouped by the name their runners
 * report. The newest report of a machine decides the tools it accepts.
 */
export async function listMachines(
	db: DbQueryClient,
	params: { orgId: string; at?: string },
): Promise<ListMachinesResult[]> {
	const now = Date.parse(params.at ?? new Date().toISOString());
	const [rows, polls] = await db.batch([
		db
			.select({
				machineName: dispatcherHealthReports.machineName,
				executor: dispatcherHealthReports.executor,
				running: dispatcherHealthReports.running,
				duty: dispatcherHealthReports.duty,
				reportedAt: dispatcherHealthReports.reportedAt,
				cliVersion: dispatcherHealthReports.cliVersion,
				machineTools: dispatcherHealthReports.machineTools,
			})
			.from(dispatcherHealthReports)
			.where(
				and(
					eq(dispatcherHealthReports.orgId, params.orgId),
					isNotNull(dispatcherHealthReports.machineName),
				),
			)
			.orderBy(asc(dispatcherHealthReports.reportedAt)),
		db
			.select({
				machineName: machineToolPolls.machineName,
				lastPolledAt: machineToolPolls.lastPolledAt,
			})
			.from(machineToolPolls)
			.where(eq(machineToolPolls.orgId, params.orgId)),
	]);
	const machines = new Map<string, ListMachinesResult & { key: string }>();
	for (const row of rows) {
		if (!row.machineName) continue;
		const key = row.machineName.toLowerCase();
		const machine: ListMachinesResult & { key: string } = machines.get(key) ?? {
			key,
			machineName: row.machineName,
			executors: [],
			lastSeenAt: row.reportedAt,
			cliVersion: null,
			machineTools: [],
			online: false,
		};
		// Rows arrive oldest first, so the newest report wins.
		machine.machineName = row.machineName;
		machine.lastSeenAt = row.reportedAt;
		machine.cliVersion = row.cliVersion ?? machine.cliVersion;
		if (Array.isArray(row.machineTools))
			machine.machineTools = [
				...new Set(row.machineTools.filter((tool) => KNOWN_TOOLS.has(tool))),
			] as StoredMachineToolName[];
		if (
			row.running &&
			now - Date.parse(row.reportedAt) <= MACHINE_ONLINE_WINDOW_MS &&
			row.machineTools?.includes("dispatch_work_item")
		) {
			for (const route of row.duty?.desktopRoutes ?? []) {
				const routes = (machine.desktopRoutes ??= []);
				if (
					routes.length < 100 &&
					!routes.some(
						(r) =>
							r.executor === route.executor &&
							r.capability === route.capability,
					)
				)
					routes.push(route);
			}
		}
		// The supervisor's own heartbeat row is not an agent the machine runs.
		if (
			row.executor !== "supervisor" &&
			!machine.executors.includes(row.executor)
		)
			machine.executors.push(row.executor);
		machines.set(key, machine);
	}
	for (const poll of polls) {
		const machine = machines.get(poll.machineName);
		if (machine && poll.lastPolledAt > machine.lastSeenAt)
			machine.lastSeenAt = poll.lastPolledAt;
	}
	return [...machines.values()]
		.map(({ key: _key, ...machine }) => ({
			...machine,
			executors: machine.executors.sort(),
			online: now - Date.parse(machine.lastSeenAt) <= MACHINE_ONLINE_WINDOW_MS,
		}))
		.sort((a, b) => a.machineName.localeCompare(b.machineName));
}

/**
 * Whose computer each machine is, by its lowercase name: the account its
 * runners sign in with, such as `user:<id>`. Null when no report names an
 * account or when reports for that name come from more than one account.
 */
export async function listMachineOwners(
	db: DbQueryClient,
	params: { orgId: string },
): Promise<Map<string, string | null>> {
	const rows = await db
		.selectDistinct({
			machineName: dispatcherHealthReports.machineName,
			reportedBy: dispatcherHealthReports.reportedBy,
		})
		.from(dispatcherHealthReports)
		.where(
			and(
				eq(dispatcherHealthReports.orgId, params.orgId),
				isNotNull(dispatcherHealthReports.machineName),
			),
		);
	const owners = new Map<string, string | null>();
	for (const row of rows) {
		if (!row.machineName) continue;
		const key = row.machineName.toLowerCase();
		const account = row.reportedBy ?? null;
		owners.set(
			key,
			owners.has(key) && owners.get(key) !== account ? null : account,
		);
	}
	return owners;
}

/**
 * True when `reportedBy` sent a health report for this machine under this
 * reporter id. Only then may the caller claim the machine's tool calls.
 */
export async function isMachineReporter(
	db: DbQueryClient,
	params: {
		orgId: string;
		reporterId: string;
		machineName: string;
		reportedBy: string;
	},
): Promise<boolean> {
	const rows = await db
		.select({ reporterId: dispatcherHealthReports.reporterId })
		.from(dispatcherHealthReports)
		.where(
			and(
				eq(dispatcherHealthReports.orgId, params.orgId),
				eq(dispatcherHealthReports.reporterId, params.reporterId),
				eq(dispatcherHealthReports.machineName, params.machineName),
				eq(dispatcherHealthReports.reportedBy, params.reportedBy),
			),
		)
		.limit(1);
	return rows.length > 0;
}
