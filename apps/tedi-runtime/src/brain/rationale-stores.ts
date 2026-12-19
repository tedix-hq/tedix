import type { CompiledDirective } from "@tedix/context-core/compiler";

export interface OpenRationaleRecord {
	id: string;
	actionHash: string;
	action: string;
	category: string;
	createdAt: number;
	traceId?: string;
	runId?: string;
	workItemId?: string;
	objectiveId?: string;
	sourceSessionId?: string;
}

export interface RationaleBridgeState {
	records: OpenRationaleRecord[];
}

export interface RationaleStateStore {
	load(): Promise<RationaleBridgeState>;
	save(state: RationaleBridgeState): Promise<void>;
}

export interface DirectiveStore {
	load(): Promise<CompiledDirective[]>;
	save(directives: CompiledDirective[]): Promise<void>;
}
