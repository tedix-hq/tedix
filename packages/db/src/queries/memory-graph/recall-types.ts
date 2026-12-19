import type { TenantScope } from "../../tenant-scope";

export interface RecallScope extends TenantScope {
	tediId?: string;
	domainIds?: string[];
	factTypes?: string[];
	minConfidence?: number;
	includeGraphAnchors?: boolean;
	now?: string;
}

export interface RecallCandidate {
	factId: string;
	score: number;
}
