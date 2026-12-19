import type { HomeChildRunEvidence } from "@tedix/api-contract/schemas/kernel-child-runs";
import type { KernelWakeQueue } from "../../schema/kernel-child-run-coordination";
import type {
	KernelRequestRow,
	kernelRequestEvents,
} from "../../schema/kernel-requests";

export interface PersonalHomeOwner {
	organizationId: string;
	userId: string;
}

export interface PersonalHomeRows {
	requests: [KernelRequestRow, ...(typeof kernelRequestEvents.$inferSelect)[]];
	wakes: KernelWakeQueue[];
	artifacts: HomeChildRunEvidence["artifacts"];
}

/** Internal only. The API supplies the current page after canonical access checks. */
export interface PersonalHomeRuntime {
	refreshPersonalHomePage<Kind extends keyof PersonalHomeRows>(
		owner: PersonalHomeOwner,
		kind: Kind,
		key: string,
		rows: PersonalHomeRows[Kind],
	): Promise<PersonalHomeRows[Kind]>;
}
