import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { WorkCaseStage } from "../../schema/work-case-status";

export interface CreateWorkCaseParams {
	id: string;
	orgId: string;
	projectId?: string | null;
	objectiveId?: string | null;
	title: string;
	description?: string | null;
	kind: string;
	stage?: WorkCaseStage;
	accountableOwnerType: "user" | "tedi" | "system";
	accountableOwnerId: string;
	openedAt: string;
	targetResolutionAt?: string | null;
	proofRef?: string | null;
	metadata?: Record<string, JsonValue>;
	now: string;
}

export interface UpdateWorkCaseParams {
	orgId: string;
	caseId: string;
	expectedVersion: number;
	title?: string;
	description?: string | null;
	kind?: string;
	accountableOwnerType?: "user" | "tedi" | "system";
	accountableOwnerId?: string;
	targetResolutionAt?: string | null;
	proofRef?: string | null;
	stage?: WorkCaseStage;
	metadata?: Record<string, JsonValue>;
	now: string;
}
