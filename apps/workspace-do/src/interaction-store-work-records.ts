import type { OrganizationWorkRecordRuntime } from "@tedix/db/queries/durable-sqlite/organization-work-record-rpc";
import {
	applyWorkRecordSource,
	compareWorkRecord,
} from "./organization-work-record-merge";
import {
	WorkRecordConflict,
	exportWorkRecords,
	restoreWorkRecords,
	snapshotLinks,
} from "./organization-work-records";
import { withPilotTransaction } from "./interaction-store-machines";
import type { InteractionStorePilotHost } from "./organization-interaction-store";

async function workRecord(
	host: InteractionStorePilotHost,
	input: { orgId: string; workItemId: string },
	apply: boolean,
) {
	host.requirePilot(input.orgId);
	const sql = host.store(input.orgId);
	const { readWorkRecordSource } =
		await import("@tedix/db/queries/work-items/organization-records");
	return host.serialized(() =>
		host.withShared(async (db) => {
			const source = await readWorkRecordSource(db, input);
			return host.transactionSync(() => {
				if (apply && source)
					applyWorkRecordSource(sql, source, new Date().toISOString());
				return compareWorkRecord(sql, input.workItemId, source);
			});
		}),
	);
}

/** Bring one Work Item's copy level with the shared store and report parity. */
export function pilotWorkRecordSync(
	host: InteractionStorePilotHost,
	input: { orgId: string; workItemId: string },
) {
	return workRecord(host, input, true);
}

export function pilotWorkRecordParity(
	host: InteractionStorePilotHost,
	input: { orgId: string; workItemId: string },
) {
	return workRecord(host, input, false);
}

export function pilotWorkRecordExport(
	host: InteractionStorePilotHost,
	input: { orgId: string },
) {
	return withPilotTransaction(host, input.orgId, (sql) =>
		exportWorkRecords(sql, input.orgId),
	);
}

export function pilotWorkRecordRestore(
	host: InteractionStorePilotHost,
	input: Parameters<
		OrganizationWorkRecordRuntime["organizationWorkRecordRestore"]
	>[0],
) {
	host.requirePilot(input.orgId);
	const sql = host.store(input.orgId);
	// A refusal is returned, so it never breaks the object's input gate.
	if (!input.authorizedBy)
		return Promise.resolve({
			refused: "A restore needs the person who authorized it",
		});
	if (input.snapshot.orgId !== input.orgId)
		return Promise.resolve({
			refused: "The snapshot belongs to another organization",
		});
	return host.serialized(async () => {
		const { readWorkRecordLinkOwners } =
			await import("@tedix/db/queries/work-items/organization-records");
		// A link is placed in this organization by the shared store, never
		// by the snapshot that names it.
		const owners = await host.withShared((db) =>
			readWorkRecordLinkOwners(db, snapshotLinks(input.snapshot)),
		);
		try {
			return host.transactionSync(() => restoreWorkRecords(sql, input, owners));
		} catch (error) {
			if (error instanceof WorkRecordConflict)
				return { refused: error.message };
			throw error;
		}
	});
}
