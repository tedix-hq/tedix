/**
 * Approved on Work bf90f6c8 (card 9855cbfa, Back up, then delete). One call
 * that never deletes: it saves every row of items, jobs, app_templates and
 * memory_fact_citation_backfills to private storage, reads the file back and
 * compares it. Called again, it compares the saved file with the live rows, so
 * the drop can wait for a fresh match. The rows may hold customer content and
 * leave production only as that file; the report returns counts and a digest.
 */
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import {
	LEFTOVER_TABLES,
	readLeftoverTableRows,
	type LeftoverTable,
} from "@tedix/db/queries/leftover-table-backup";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import * as z from "zod";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";
import { productionWriteGrant } from "./production-reports-write-grants";

const APPROVED: Record<LeftoverTable, number> = {
	items: 5,
	jobs: 0,
	app_templates: 2,
	memory_fact_citation_backfills: 50,
};

const BackupSchema = z.object({
	takenAt: z.string(),
	tables: z.record(z.string(), z.array(z.unknown())),
});

export async function backUpLeftoverTables(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const { env, db } = input.context;
	const grant = productionWriteGrant("backup_leftover_tables", env);
	if (!grant) throw new Error("Missing write grant");
	const live = await readLeftoverTableRows(db);
	const report = (row: ProductionReportRun["rows"][number]) => ({
		rows: [row],
		complete: true,
		nextCursor: null,
		store: "postgres",
	});
	const present = LEFTOVER_TABLES.filter((table) => live.tables[table]);
	if (!present.length) return report({ step: "absent" });
	if (present.length !== LEFTOVER_TABLES.length)
		throw new Error(
			`Only ${present.join(", ")} still exist; the tables are half dropped and nothing was saved`,
		);
	const counts = Object.fromEntries(
		LEFTOVER_TABLES.map((table) => [table, live.tables[table]!.length]),
	);
	if (LEFTOVER_TABLES.some((table) => counts[table] !== APPROVED[table]))
		throw new Error(
			`Found ${JSON.stringify(counts)}, not the approved ${JSON.stringify(APPROVED)}; nothing saved`,
		);
	const bucket = env.TEDI_R2_BUCKET;
	const key = `private/leftover-table-backups/v1/${grant.approvalRequestId}.json`;
	const saved = await bucket.get(key).then((object) => object?.text());
	const backup = saved
		? BackupSchema.parse(JSON.parse(saved))
		: { takenAt: input.now.toISOString(), tables: live.tables };
	const text = saved ?? stableStringify(backup);
	const summary = {
		backup: await sha256Hex(text),
		backupTakenAt: backup.takenAt,
		items: counts.items!,
		jobs: counts.jobs!,
		appTemplates: counts.app_templates!,
		citationMarkers: counts.memory_fact_citation_backfills!,
		widgetEvents: live.widgetEvents.rows,
		widgetEventsWithItemId: live.widgetEvents.withItemId,
	};
	if (saved) {
		if (stableStringify(backup.tables) !== stableStringify(live.tables))
			throw new Error("The rows differ from the saved backup; do not drop");
		return report({ step: "verify", ...summary });
	}
	await bucket.put(key, text);
	if ((await (await bucket.get(key))?.text()) !== text)
		throw new Error("The backup could not be read back");
	return report({ step: "backup", ...summary });
}
