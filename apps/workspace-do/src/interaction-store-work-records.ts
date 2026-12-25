import {
	applyWorkRecordSource,
	compareWorkRecord,
} from "./organization-work-record-merge";
import { exportWorkRecords } from "./organization-work-records";
import { withPilotTransaction } from "./interaction-store-machines";
import type { InteractionStorePilotHost } from "./organization-interaction-store";

async function workRecord(
	host: InteractionStorePilotHost,
	input: { orgId: string; workItemId: string },
	apply: boolean,
) {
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

/** Compare the copy with the shared store without writing either. */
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
