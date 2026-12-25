/**
 * The organizations' real computer-call store for API tests: the statements of
 * `apps/workspace-do`, run on one in-memory SQLite database per organization.
 */

import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { OrganizationMachineRuntime } from "@tedix/db/queries/durable-sqlite/organization-machine-rpc";
import {
	claimRound,
	createCall,
	listCalls,
	listTediCalls,
	readCall,
	recoverCommand,
	stopPendingCommand,
} from "../../workspace-do/src/organization-machine-calls";
import {
	acquireConnectionLease,
	readLeaseRefs,
	saveLeaseRefs,
} from "../../workspace-do/src/organization-machine-leases";
import { MACHINE_STATE_SCHEMA } from "../../workspace-do/src/organization-machine-schema";
import {
	exportState,
	restoreState,
} from "../../workspace-do/src/organization-machine-state";

function storage(database: DatabaseSync): SqlStorage {
	return {
		exec(query: string, ...bindings: SQLInputValue[]) {
			const rows = database.prepare(query).all(...bindings);
			const { changes } = database
				.prepare("SELECT changes() AS changes")
				.get()!;
			return {
				toArray: () => rows,
				one: () => rows[0]!,
				rowsWritten: Number(changes),
			};
		},
	} as unknown as SqlStorage;
}

export function createOrganizationMachineFixture() {
	const databases = new Map<string, DatabaseSync>();
	const database = (orgId: string) => {
		let found = databases.get(orgId);
		if (!found) {
			found = new DatabaseSync(":memory:");
			found.exec(MACHINE_STATE_SCHEMA);
			databases.set(orgId, found);
		}
		return found;
	};
	const store = (orgId: string) => storage(database(orgId));
	const now = () => new Date().toISOString();
	const runtime: OrganizationMachineRuntime = {
		organizationMachineCallCreate: async (p) =>
			createCall(store(p.orgId), { ...p, at: p.at ?? now() }),
		organizationMachineCallCoverage: async (p) =>
			p.ids.filter((id) => readCall(store(p.orgId), id, now())).length,
		organizationMachineCallRead: async (p) =>
			readCall(store(p.orgId), p.id, p.at ?? now()),
		organizationMachineCallsList: async (p) => listCalls(store(p.orgId), p),
		organizationMachineTediCalls: async (p) => listTediCalls(store(p.orgId), p),
		organizationMachineCommandStop: async (p) =>
			stopPendingCommand(store(p.orgId), p.id, p.at ?? now(), p.stopExpiredAt),
		organizationMachineCommandRecover: async (p) =>
			recoverCommand(store(p.orgId), p),
		organizationMachineClaim: async (p) =>
			claimRound(store(p.orgId), { ...p, at: p.at ?? now() }),
		organizationMachineLeaseAcquire: async (p) =>
			acquireConnectionLease(store(p.orgId), p),
		saveWorkstationLeaseRefs: async (p) => saveLeaseRefs(store(p.orgId), p),
		readWorkstationLeaseRefs: async (p) =>
			readLeaseRefs(store(p.orgId), p.leaseId, p.revision),
		organizationMachineStateExport: async (p) =>
			exportState(store(p.orgId), p.orgId),
		organizationMachineStateRestore: async (p) =>
			restoreState(store(p.orgId), p),
	};
	return {
		runtime,
		/** Reads or edits one organization's stored rows directly. */
		query: (orgId: string, sql: string, params: SQLInputValue[] = []) =>
			database(orgId)
				.prepare(sql)
				.all(...params)
				.map((row) => ({ ...row })),
	};
}
