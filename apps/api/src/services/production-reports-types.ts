import type { ProductionReportRow } from "@tedix/api-contract/schemas/production-reports";
import type { BaseContext } from "../rpc/context";

export interface ProductionReportRun {
	rows: ProductionReportRow[];
	complete: boolean;
	nextCursor: string | null;
	store: string | null;
}

/** A caller sent a cursor this version did not make, so the position is unknown. */
export class ProductionReportCursorError extends Error {}

export interface ProductionReportRunInput {
	context: BaseContext;
	organizationId: string;
	cursor?: string;
	deadline: number;
	now: Date;
}
