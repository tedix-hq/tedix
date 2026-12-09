import { DurableObject } from "cloudflare:workers";
import {
	censusLegacyObject,
	readFacetLegacyCensus,
	type LegacyFacetCensus,
	type LegacyObjectCensus,
} from "./legacy-census";
import { readStoredRuntimeAdmission } from "./runtime-admission-do";

type Storage = Pick<DurableObjectStorage, "sql" | "transactionSync">;

/** Historical replay seals forbid Agent/Pi execution on this object forever. */
function holdsHistoricalReplaySeals(storage: Storage): boolean {
	const table = storage.sql
		.exec(
			"SELECT 1 FROM sqlite_master WHERE type='table' AND name='historical_replay_seals'",
		)
		.toArray();
	if (table.length === 0) return false;
	return (
		storage.sql.exec("SELECT 1 FROM historical_replay_seals LIMIT 1").toArray()
			.length > 0
	);
}

/** True when the object must never run Agent or Pi code: not admitted, or sealed. */
export function requiresInertReceiver(storage: Storage, objectId: string) {
	const admission = readStoredRuntimeAdmission(storage, objectId);
	if (admission && admission.state !== "active") return true;
	return holdsHistoricalReplaySeals(storage);
}

/**
 * Storage-preserving receiver for a non-admitted object. No lifecycle; the
 * only RPC is the read-only legacy census, which starts no runtime code.
 */
export class InertRuntimeDO extends DurableObject<Cloudflare.Env> {
	legacyCensus(): Promise<LegacyObjectCensus> {
		return censusLegacyObject(this.ctx, "inert", false);
	}
	/** Reached when an inert facet is already running; reports "runtime" so it is never aborted. */
	legacyCensusFacet(): LegacyFacetCensus {
		return readFacetLegacyCensus(this.ctx.storage, "runtime");
	}
	override async fetch(): Promise<Response> {
		return new Response("runtime object is not admitted", { status: 423 });
	}
	override async alarm(): Promise<void> {
		await this.ctx.storage.deleteAlarm();
	}
}
