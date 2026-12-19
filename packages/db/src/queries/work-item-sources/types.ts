import type { WorkItemSourceKind } from "../../schema/work-item-sources";

export class WorkItemSourceError extends Error {
	constructor(
		message: string,
		readonly reason:
			| "no_owner"
			| "owner_not_found"
			| "owner_wrong_org"
			| "not_found",
	) {
		super(message);
		this.name = "WorkItemSourceError";
	}
}

export interface AttachSourceInput {
	id: string;
	orgId: string;
	projectId?: string | null;
	workItemId?: string | null;
	provider: string;
	externalId: string;
	kind?: WorkItemSourceKind;
	externalUrl?: string | null;
	title?: string | null;
	contentHash?: string | null;
	attributedTo?: string | null;
	metadata?: Record<string, unknown>;
	now: string;
}
