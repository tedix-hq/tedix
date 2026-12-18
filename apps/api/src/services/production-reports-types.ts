import type { ProductionReportRow } from "@tedix/api-contract/schemas/production-reports";
import type { BaseContext } from "../rpc/context";

export interface ProductionReportRun {
	rows: ProductionReportRow[];
	complete: boolean;
	nextCursor: string | null;
	store: string | null;
}

export interface ProductionReportRunInput {
	context: BaseContext;
	organizationId: string;
	cursor?: string;
	deadline: number;
	now: Date;
}
