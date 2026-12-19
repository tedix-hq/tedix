import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	workCases as d1WorkCases,
	type WorkCase,
} from "../../schema/work-cases";
import { WorkControlError, requireWorkCase } from "./factory-validation";

export interface WorkCaseNote {
	id: string;
	caseId: string;
	authorType: "user" | "tedi" | "system" | "external_agent";
	authorId: string | null;
	body: string;
	createdAt: string;
}

const WORK_CASE_NOTE_LIMIT = 200;

/** Epic comments, oldest first. Epics are not Work Items, so they live on the epic row. */
export function workCaseNotes(workCase: WorkCase): WorkCaseNote[] {
	const notes = workCase.metadata?.notes;
	return Array.isArray(notes) ? (notes as unknown as WorkCaseNote[]) : [];
}

/** Append a comment to an epic behind its version fence, keeping the newest 200. */
export async function addWorkCaseNote(
	db: DbQueryClient,
	p: {
		orgId: string;
		caseId: string;
		note: Omit<WorkCaseNote, "caseId">;
	},
): Promise<WorkCaseNote> {
	const workCases = coreTable(db, d1WorkCases);
	const prior = await requireWorkCase(db, p.orgId, p.caseId);
	const note: WorkCaseNote = { ...p.note, caseId: p.caseId };
	const notes = [...workCaseNotes(prior), note].slice(-WORK_CASE_NOTE_LIMIT);
	const row = (
		await db
			.update(workCases)
			.set({
				metadata: { ...prior.metadata, notes: notes as unknown as JsonValue },
				updatedAt: note.createdAt,
				version: sql`${workCases.version} + 1`,
			})
			.where(
				and(
					eq(workCases.orgId, p.orgId),
					eq(workCases.id, p.caseId),
					eq(workCases.version, prior.version),
				),
			)
			.returning({ id: workCases.id })
	)[0];
	if (!row) throw new WorkControlError("CONFLICT", "Epic version changed");
	return note;
}
