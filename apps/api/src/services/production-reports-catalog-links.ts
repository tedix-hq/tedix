/**
 * Approved on Work 29f5393d, in two calls that each fit a short request. The
 * first saves the broken links and changes nothing; the second repairs them in
 * one transaction. The rows come from the reviewed SQL file, which stays in its
 * private workspace: the write grant names the file and its digest is pinned
 * here. The statements are `applyCatalogLinkRepair`, never the file's.
 */
import { workspaceFileKey } from "@tedix/api-contract/schemas/workspace-files";
import {
	applyCatalogLinkRepair,
	countCatalogLinks,
	listBrokenCatalogLinks,
	type CatalogLinkRepairPlan,
} from "@tedix/db/queries/catalog-link-repair";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import * as z from "zod";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";
import { productionWriteGrant } from "./production-reports-write-grants";

const REVIEWED_SHA256 =
	"3457ae8ea438ff9a8473acb712bb8e0d1cc558a33cde8d95fc845bc96eb4946f";

/** The day the repair was planned. A plain date sorts before every time on it. */
const PLANNED_ON = "2026-12-27";

export async function runCatalogLinkHealth({
	context,
}: ProductionReportRunInput): Promise<ProductionReportRun> {
	return {
		rows: [await countCatalogLinks(context.db, PLANNED_ON)],
		complete: true,
		nextCursor: null,
		store: "postgres",
	};
}

const BackupSchema = z.object({
	takenAt: z.string(),
	links: z.array(
		z.object({
			appId: z.string(),
			slug: z.string(),
			organizationId: z.string().nullable(),
			sourceAppId: z.string().nullable(),
			catalogAppId: z.string(),
			updatedAt: z.string().nullable(),
		}),
	),
});
type Backup = z.infer<typeof BackupSchema>;

/** The rows of one `INSERT INTO <table> VALUES` list, one row per line. */
function reviewedRows(file: string, table: string): string[][] {
	const head = `INSERT INTO ${table} VALUES\n`;
	const start = file.indexOf(head);
	const end = file.indexOf("\n;", start);
	if (start < 0 || end < 0) throw new Error(`No reviewed ${table} rows`);
	return file
		.slice(start + head.length, end)
		.split("\n")
		.map((line) => {
			const row = /^\s*\(('(?:[^']|'')*'(?:, '(?:[^']|'')*')*)\),?\s*(?:--.*)?$/
				.exec(line)
				?.at(1);
			if (!row) throw new Error(`Unreadable reviewed ${table} row`);
			return [...row.matchAll(/'((?:[^']|'')*)'/g)].map((value) =>
				value[1]!.replaceAll("''", "'"),
			);
		});
}

function reviewedPlan(file: string): CatalogLinkRepairPlan {
	const plan: CatalogLinkRepairPlan = {
		links: reviewedRows(file, "plan").map(([app_id, old_id, new_id, grp]) => ({
			app_id: app_id!,
			old_id: old_id!,
			new_id: new_id!,
			grp: grp!,
		})),
		entries: reviewedRows(file, "new_entry").map(([id, name, tool_source]) => ({
			id: id!,
			name: name!,
			tool_source: tool_source!,
		})),
		targets: reviewedRows(file, "target").map(
			([id, endpoint_hash, status]) => ({
				id: id!,
				endpoint_hash: endpoint_hash!,
				status: status!,
			}),
		),
	};
	const group = (name: string) =>
		plan.links.filter(({ grp }) => grp === name).length;
	const counts = [group("A"), group("B"), group("C"), plan.entries.length];
	if (counts.join() !== "30,19,67,28" || plan.links.length !== 116)
		throw new Error("The reviewed rows are not the approved counts");
	return plan;
}

/** The saved links are exactly the reviewed ones. */
function matchesPlan(backup: Backup, plan: CatalogLinkRepairPlan) {
	const saved = new Map(
		backup.links.map(({ appId, catalogAppId }) => [appId, catalogAppId]),
	);
	return (
		backup.links.length === plan.links.length &&
		plan.links.every(({ app_id, old_id }) => saved.get(app_id) === old_id)
	);
}

export async function repairCatalogLinks(
	input: ProductionReportRunInput,
	reviewedSha256 = REVIEWED_SHA256,
): Promise<ProductionReportRun> {
	const { env, db } = input.context;
	const grant = productionWriteGrant("repair_catalog_links", env);
	if (!grant?.reviewedFile)
		throw new Error("The write grant names no reviewed file");
	const { workspaceId, resourceId } = grant.reviewedFile;
	const key = `private/catalog-link-backups/v1/${grant.approvalRequestId}.json`;
	const bucket = env.TEDI_R2_BUCKET;
	const [file, saved] = await Promise.all([
		env.SKILL_ARTIFACTS.get(
			workspaceFileKey(input.organizationId, workspaceId, resourceId),
		).then((object) => object?.text()),
		bucket.get(key).then((object) => object?.text()),
	]);
	if (!file || (await sha256Hex(file)) !== reviewedSha256)
		throw new Error("The reviewed file is missing or changed");
	const plan = reviewedPlan(file);
	const backup: Backup = saved
		? BackupSchema.parse(JSON.parse(saved))
		: {
				takenAt: input.now.toISOString(),
				links: await listBrokenCatalogLinks(db),
			};
	if (!matchesPlan(backup, plan))
		throw new Error(
			`${backup.links.length} broken links differ from the ${plan.links.length} reviewed ones; nothing changed`,
		);
	const text = saved ?? JSON.stringify(backup, null, "\t");
	const summary = {
		backup: await sha256Hex(text),
		backupTakenAt: backup.takenAt,
		backupRows: backup.links.length,
	};
	const report = (row: ProductionReportRun["rows"][number]) => ({
		rows: [row],
		complete: true,
		nextCursor: null,
		store: "postgres",
	});
	if (!saved) {
		await bucket.put(key, text);
		if ((await (await bucket.get(key))?.text()) !== text)
			throw new Error("The backup could not be read back");
		return report({ step: "backup", ...summary });
	}
	if (Date.now() >= input.deadline)
		throw new Error("The time for this call is used up; nothing changed");
	return report({
		step: "repair",
		...summary,
		...(await applyCatalogLinkRepair(db, plan)),
	});
}
