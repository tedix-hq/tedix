import { asc, getTableName, gt } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { coreTable } from "../core-store/client";
import {
	tediPluginEvents as schemaTediPluginEvents,
	tediPluginInstalls as schemaTediPluginInstalls,
	tediPlugins as schemaTediPlugins,
} from "../schema/plugins";
import type { RetiredPluginTableReportRow } from "./production-reports";

const PAGE = 500;

function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value && typeof value === "object")
		return `{${Object.keys(value)
			.sort()
			.map(
				(key) =>
					`${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`,
			)
			.join(",")}}`;
	return JSON.stringify(value ?? null);
}

async function sha256(lines: string[]): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(lines.join("\n")),
	);
	return [...new Uint8Array(digest)]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
}

/**
 * Parity evidence before dropping the plugin tables (Work b38a97b2): per
 * table and organization, the row count and a SHA-256 over the rows in id
 * order, each row with sorted keys and JSON columns parsed, so a D1 and a
 * Postgres copy of the same rows hash alike. Returns no stored value.
 */
export async function readRetiredPluginTablesReport(
	db: DbQueryClient,
	input: { deadline: number },
): Promise<{ rows: RetiredPluginTableReportRow[]; complete: boolean }> {
	const tables = [
		{ table: coreTable(db, schemaTediPlugins), org: "authorOrgId" },
		{ table: coreTable(db, schemaTediPluginInstalls), org: "orgId" },
		{ table: coreTable(db, schemaTediPluginEvents), org: "orgId" },
	] as const;
	const rows: RetiredPluginTableReportRow[] = [];
	for (const { table, org } of tables) {
		const name = getTableName(table);
		const byOrg = new Map<string, string[]>();
		let after: string | undefined;
		for (;;) {
			if (Date.now() >= input.deadline) return { rows, complete: false };
			const page: Record<string, unknown>[] = await db
				.select()
				.from(table)
				.where(after === undefined ? undefined : gt(table.id, after))
				.orderBy(asc(table.id))
				.limit(PAGE);
			for (const row of page) {
				const organizationId = (row[org] as string | null) ?? "";
				const lines = byOrg.get(organizationId) ?? [];
				lines.push(canonical(row));
				byOrg.set(organizationId, lines);
			}
			if (page.length < PAGE) break;
			after = page.at(-1)!.id as string;
		}
		if (byOrg.size === 0)
			rows.push({ table: name, organizationId: null, rows: 0, sha256: null });
		for (const [organizationId, lines] of [...byOrg].sort(([a], [b]) =>
			a.localeCompare(b),
		))
			rows.push({
				table: name,
				organizationId: organizationId || null,
				rows: lines.length,
				sha256: await sha256(lines),
			});
	}
	return { rows, complete: true };
}
