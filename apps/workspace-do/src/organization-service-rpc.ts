import type { BillingReadPosition } from "@tedix/db/queries/durable-sqlite/billing-read-counts";
import { WorkerEntrypoint } from "cloudflare:workers";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { WorkspaceEnv } from "./env";
import type {
	GatewayChangeRecordCheckpointQuery,
	GatewayChangeRecordRangeParams,
	OrganizationLogAppendInput,
	OrganizationLogRetentionRuntime,
	OrganizationLogRuntime,
	OrganizationAuditRuntime,
	OrganizationAuditEvent,
} from "@tedix/db/queries/durable-sqlite/organization-log-rpc";
import type { OrganizationMachineRuntime } from "@tedix/db/queries/durable-sqlite/organization-machine-rpc";
import { organizationLog } from "./organization-log-stub";
import {
	type CountedStore,
	readBillingReadCounts,
	readOrganizationLogCensus,
	readOrganizationStoreCensus,
} from "./organization-store-census";
import type { OrganizationInteractionStore } from "./organization-interaction-store";

export abstract class OrganizationServiceRpc
	extends WorkerEntrypoint<WorkspaceEnv>
	implements
		OrganizationLogRuntime,
		OrganizationLogRetentionRuntime,
		OrganizationAuditRuntime
{
	#interactionStore(orgId: string) {
		const bindings = this.env as WorkspaceEnv & {
			ORGANIZATION_INTERACTIONS?: DurableObjectNamespace;
		};
		if (!bindings.ORGANIZATION_INTERACTIONS)
			throw new Error("Organization Work store is unavailable");
		return durableObjectStubByName(
			bindings.ORGANIZATION_INTERACTIONS,
			bindings,
			`org:${orgId}`,
		) as unknown as {
			leaseRevisionBackup: OrganizationInteractionStore["leaseRevisionBackup"];
			copyInlineLeaseBodies: OrganizationInteractionStore["copyInlineLeaseBodies"];
			machineCallCreate: OrganizationMachineRuntime["organizationMachineCallCreate"];
			machineCallCoverage: OrganizationMachineRuntime["organizationMachineCallCoverage"];
			machineCallRead: OrganizationMachineRuntime["organizationMachineCallRead"];
			machineCallsList: OrganizationMachineRuntime["organizationMachineCallsList"];
			machineTediCalls: OrganizationMachineRuntime["organizationMachineTediCalls"];
			machineCommandStop: OrganizationMachineRuntime["organizationMachineCommandStop"];
			machineCommandRecover: OrganizationMachineRuntime["organizationMachineCommandRecover"];
			machineClaim: OrganizationMachineRuntime["organizationMachineClaim"];
			machineLeaseAcquire: OrganizationMachineRuntime["organizationMachineLeaseAcquire"];
			saveWorkstationLeaseRefs: OrganizationMachineRuntime["saveWorkstationLeaseRefs"];
			readWorkstationLeaseRefs: OrganizationMachineRuntime["readWorkstationLeaseRefs"];
			machineStateExport: OrganizationMachineRuntime["organizationMachineStateExport"];
			machineStateRestore: OrganizationMachineRuntime["organizationMachineStateRestore"];
		};
	}

	/** Row counts of existing stores, by object ID; never creates one. */
	organizationStoreCensus(objectIds: string[]) {
		return readOrganizationStoreCensus(this.env, objectIds);
	}

	/** Table names of existing log stores, by object ID. */
	organizationLogCensus(objectIds: string[]) {
		return readOrganizationLogCensus(this.env, objectIds);
	}

	/** Rows that name a billing read, per existing store and table. */
	storedBillingReadCounts(
		store: CountedStore,
		objectIds: string[],
		from?: BillingReadPosition,
	) {
		return readBillingReadCounts(this.env, store, objectIds, from);
	}

	leaseRevisionBackup(
		...args: Parameters<OrganizationInteractionStore["leaseRevisionBackup"]>
	) {
		return this.#interactionStore(args[0]).leaseRevisionBackup(...args);
	}

	copyInlineLeaseBodies(
		...args: Parameters<OrganizationInteractionStore["copyInlineLeaseBodies"]>
	) {
		return this.#interactionStore(args[0]).copyInlineLeaseBodies(...args);
	}

	organizationMachineCallCreate(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineCallCreate"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).machineCallCreate(input);
	}

	organizationMachineCallCoverage(input: { orgId: string; ids: string[] }) {
		return this.#interactionStore(input.orgId).machineCallCoverage(input);
	}

	organizationMachineCallRead(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineCallRead"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).machineCallRead(input);
	}

	organizationMachineCallsList(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineCallsList"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).machineCallsList(input);
	}

	organizationMachineTediCalls(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineTediCalls"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).machineTediCalls(input);
	}

	organizationMachineCommandStop(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineCommandStop"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).machineCommandStop(input);
	}

	organizationMachineCommandRecover(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineCommandRecover"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).machineCommandRecover(input);
	}

	organizationMachineClaim(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineClaim"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).machineClaim(input);
	}

	organizationMachineLeaseAcquire(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineLeaseAcquire"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).machineLeaseAcquire(input);
	}

	organizationMachineStateExport(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineStateExport"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).machineStateExport(input);
	}

	organizationMachineStateRestore(
		input: Parameters<
			OrganizationMachineRuntime["organizationMachineStateRestore"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).machineStateRestore(input);
	}

	saveWorkstationLeaseRefs(
		input: Parameters<
			OrganizationMachineRuntime["saveWorkstationLeaseRefs"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).saveWorkstationLeaseRefs(input);
	}

	readWorkstationLeaseRefs(
		input: Parameters<
			OrganizationMachineRuntime["readWorkstationLeaseRefs"]
		>[0],
	) {
		return this.#interactionStore(input.orgId).readWorkstationLeaseRefs(input);
	}

	async organizationAuditAppend(
		organizationId: string,
		events: OrganizationAuditEvent[],
		ignoreDuplicateIds?: string[],
	) {
		const log = organizationLog(this.env, organizationId);
		return log
			? log.organizationAuditAppend(organizationId, events, ignoreDuplicateIds)
			: { status: "not_live" as const };
	}
	async organizationAuditGet(organizationId: string, id: string) {
		const log = organizationLog(this.env, organizationId);
		return log
			? log.organizationAuditGet(organizationId, id)
			: { status: "not_live" as const };
	}
	async organizationLogAppend(
		organizationId: string,
		input: OrganizationLogAppendInput,
	) {
		const log = organizationLog(this.env, organizationId);
		return log
			? log.organizationLogAppend(organizationId, input)
			: { status: "forward" as const };
	}
	async organizationLogList(
		organizationId: string,
		query: Parameters<OrganizationLogRuntime["organizationLogList"]>[1],
	) {
		const log = organizationLog(this.env, organizationId);
		return log
			? log.organizationLogList(organizationId, query)
			: { status: "not_live" as const };
	}
	async organizationLogGet(organizationId: string, id: string) {
		const log = organizationLog(this.env, organizationId);
		return log
			? log.organizationLogGet(organizationId, id)
			: { status: "not_live" as const };
	}
	async organizationLogRange(
		organizationId: string,
		range: GatewayChangeRecordRangeParams,
		page: { afterSequence?: number; limit: number },
	) {
		const log = organizationLog(this.env, organizationId);
		return log
			? log.organizationLogRange(organizationId, range, page)
			: { status: "not_live" as const };
	}
	async organizationLogCheckpoints(
		organizationId: string,
		query: GatewayChangeRecordCheckpointQuery,
	) {
		const log = organizationLog(this.env, organizationId);
		return log
			? log.organizationLogCheckpoints(organizationId, query)
			: { status: "not_live" as const };
	}
	async organizationLogRetention(
		organizationId: string,
		query: Parameters<
			OrganizationLogRetentionRuntime["organizationLogRetention"]
		>[1],
	) {
		const log = organizationLog(this.env, organizationId);
		return log
			? log.organizationLogRetention(organizationId, query)
			: { status: "not_live" as const };
	}
}
