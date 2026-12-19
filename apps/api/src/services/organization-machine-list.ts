import { isMachineWriteTool } from "@tedix/api-contract/schemas/machine-tool-names";
import type { Machine } from "@tedix/api-contract/schemas/machines";
import { listMachineDeviceNames } from "@tedix/db/queries/machine-devices";
import { listMachines } from "@tedix/db/queries/machines/reports";
import { getMachineWritesOff } from "@tedix/db/queries/runner-policy";
import type { MachineDeviceRow } from "@tedix/db/schema/machines";
import type { BaseContext } from "../rpc/orpc";
import { machineConnected } from "./machine-connections";

/** The organization's machines; one with an open connection is online, whatever its last report. */
export async function listOrganizationMachines(
	deps: Pick<BaseContext, "db" | "env">,
	orgId: string,
): Promise<Machine[]> {
	const [reported, writesOff, devices] = await Promise.all([
		listMachines(deps.db, { orgId }),
		getMachineWritesOff(deps.db, orgId),
		listMachineDeviceNames(deps.db, { orgId }),
	]);
	const link = (row: MachineDeviceRow) => ({
		deviceId: row.id,
		linkedBy: { userId: row.linkedByUserId, name: row.linkedByName },
		linkedAt: row.linkedAt,
	});
	// A revoked Mac is gone from the list even while its runner still reports.
	const machines: Machine[] = reported.flatMap((machine) => {
		const device = devices.get(machine.machineName.toLowerCase());
		if (device?.revokedAt) return [];
		return [device ? { ...machine, device: link(device) } : machine];
	});
	const listed = new Set(machines.map((m) => m.machineName.toLowerCase()));
	for (const device of devices.values())
		if (!device.revokedAt && !listed.has(device.nameKey))
			machines.push({
				machineName: device.name,
				device: link(device),
				executors: [],
				lastSeenAt: device.lastSeenAt ?? device.linkedAt,
				cliVersion: null,
				machineTools: [],
				online: false,
			});
	machines.sort((a, b) => a.machineName.localeCompare(b.machineName));
	return Promise.all(
		machines.map(async (machine) => ({
			...machine,
			machineTools: writesOff
				? machine.machineTools.filter((tool) => !isMachineWriteTool(tool))
				: machine.machineTools,
			online:
				machine.online ||
				(await machineConnected(deps.env, {
					orgId,
					machineName: machine.machineName,
				})),
		})),
	);
}
