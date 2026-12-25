import { DurableObject } from "cloudflare:workers";
import { durableObjectIdFromName } from "@tedix/worker-kit/durable-objects";
import {
	createCoreStore,
	type CoreStoreEnv,
} from "@tedix/db/core-store/client";
import type { DbQueryClient } from "@tedix/db/query-client";
import { INTERACTION_STORE_SCHEMA } from "./interaction-store-queries";
import * as machines from "./interaction-store-machines";
import { storeCensus } from "./organization-store-census";

type StoreEnv = CoreStoreEnv & {
	ORGANIZATION_INTERACTIONS: DurableObjectNamespace;
	DO_JURISDICTION?: string;
};

export interface InteractionStorePilotHost {
	store(orgId: string): SqlStorage;
	serialized<T>(operation: () => Promise<T>): Promise<T>;
	withShared<T>(operation: (db: DbQueryClient) => Promise<T>): Promise<T>;
	transactionSync<T>(operation: () => T): T;
}

/**
 * One organization's computer calls, connection leases and workstation lease
 * details. Postgres keeps everything else about the organization's Work.
 */
export class OrganizationInteractionStore extends DurableObject<StoreEnv> {
	#initialized = false;

	readonly #pilotHost: InteractionStorePilotHost = {
		store: (orgId) => this.#store(orgId),
		serialized: (operation) => this.#serialized(operation),
		withShared: (operation) => this.#withShared(operation),
		transactionSync: (operation) => this.ctx.storage.transactionSync(operation),
	};

	async #serialized<T>(operation: () => Promise<T>): Promise<T> {
		const result = await this.ctx.blockConcurrencyWhile(async () => {
			try {
				return { value: await operation() };
			} catch (error) {
				return { error };
			}
		});
		// Expected CAS refusals must not break the object's input gate.
		if ("error" in result) throw result.error;
		return result.value;
	}

	async #withShared<T>(operation: (db: DbQueryClient) => Promise<T>) {
		const core = await createCoreStore(this.env);
		try {
			return await operation(core.db);
		} finally {
			await core.close();
		}
	}

	/** Counts only, without applying the schema or naming the organization. */
	census() {
		return storeCensus(this.ctx.storage.sql);
	}

	pilotMachineCallCreate(
		input: Parameters<typeof machines.pilotMachineCallCreate>[1],
	) {
		return machines.pilotMachineCallCreate(this.#pilotHost, input);
	}

	pilotMachineCallRead(
		input: Parameters<typeof machines.pilotMachineCallRead>[1],
	) {
		return machines.pilotMachineCallRead(this.#pilotHost, input);
	}

	pilotMachineCallsList(
		input: Parameters<typeof machines.pilotMachineCallsList>[1],
	) {
		return machines.pilotMachineCallsList(this.#pilotHost, input);
	}

	pilotMachineTediCalls(
		input: Parameters<typeof machines.pilotMachineTediCalls>[1],
	) {
		return machines.pilotMachineTediCalls(this.#pilotHost, input);
	}

	pilotMachineCommandStop(
		input: Parameters<typeof machines.pilotMachineCommandStop>[1],
	) {
		return machines.pilotMachineCommandStop(this.#pilotHost, input);
	}

	pilotMachineCommandRecover(
		input: Parameters<typeof machines.pilotMachineCommandRecover>[1],
	) {
		return machines.pilotMachineCommandRecover(this.#pilotHost, input);
	}

	pilotMachineClaim(input: Parameters<typeof machines.pilotMachineClaim>[1]) {
		return machines.pilotMachineClaim(this.#pilotHost, input);
	}

	pilotMachineLeaseAcquire(
		input: Parameters<typeof machines.pilotMachineLeaseAcquire>[1],
	) {
		return machines.pilotMachineLeaseAcquire(this.#pilotHost, input);
	}

	saveWorkstationLeaseRefs(
		input: Parameters<typeof machines.saveWorkstationLeaseRefs>[1],
	) {
		return machines.saveWorkstationLeaseRefs(this.#pilotHost, input);
	}

	readWorkstationLeaseRefs(
		input: Parameters<typeof machines.readWorkstationLeaseRefs>[1],
	) {
		return machines.readWorkstationLeaseRefs(this.#pilotHost, input);
	}

	pilotWorkstationLeaseSync(
		input: Parameters<typeof machines.pilotWorkstationLeaseSync>[1],
	) {
		return machines.pilotWorkstationLeaseSync(this.#pilotHost, input);
	}

	pilotMachineStateExport(
		input: Parameters<typeof machines.pilotMachineStateExport>[1],
	) {
		return machines.pilotMachineStateExport(this.#pilotHost, input);
	}

	pilotMachineStateRestore(
		input: Parameters<typeof machines.pilotMachineStateRestore>[1],
	) {
		return machines.pilotMachineStateRestore(this.#pilotHost, input);
	}

	// A preflight must not initialize the schema or run its cleanup statements.
	pilotMachineCallCoverage({ orgId, ids }: { orgId: string; ids: string[] }) {
		this.#assertOwner(orgId);
		if (ids.length > 500) throw new Error("Too many machine call ids");
		const { sql } = this.ctx.storage;
		if (
			!sql
				.exec(
					"SELECT 1 FROM sqlite_master WHERE type='table' AND name='machine_tool_calls'",
				)
				.toArray().length
		)
			return 0;
		return sql
			.exec<{ n: number }>(
				"SELECT count(*) AS n FROM machine_tool_calls WHERE id IN (SELECT value FROM json_each(?))",
				JSON.stringify(ids),
			)
			.one().n;
	}

	#assertOwner(orgId: string) {
		const expected = durableObjectIdFromName(
			this.env.ORGANIZATION_INTERACTIONS,
			this.env,
			`org:${orgId}`,
		);
		if (!orgId || !expected.equals(this.ctx.id))
			throw new Error("Interaction store organization mismatch");
	}

	#store(orgId: string) {
		this.#assertOwner(orgId);
		const { sql } = this.ctx.storage;
		if (!this.#initialized) {
			sql.exec(INTERACTION_STORE_SCHEMA);
			this.#initialized = true;
		}
		return sql;
	}
}
