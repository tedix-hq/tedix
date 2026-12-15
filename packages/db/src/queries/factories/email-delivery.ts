import { isRecord } from "@tedix/api-contract/utils/is-record";
import { and, eq, inArray, like, sql } from "drizzle-orm";
import { alias as pgAlias, type PgTable } from "drizzle-orm/pg-core";
import { alias as sqliteAlias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../../core-store/client";
import { anyIds, coreStore, jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { skillRunArtifacts as d1SkillRunArtifacts } from "../../schema/cognitive";
import { chunkForBoundParams } from "../../utils/batch";
import { readLogStores } from "../../utils/log-store";

const text = (value: unknown): string | null =>
	typeof value === "string" && value.length > 0 ? value : null;

// The tedi email tool was renamed from email_send to send_tedi_email. Stored
// workflows can still declare email_send: the skill-runtime bridge calls the
// new tool, but its receipt keeps the declared method name.
const TEDI_EMAIL_SEND_METHODS = ["send_tedi_email", "email_send"];

export async function countFactoryEmailSends(
	db: DbQueryClient,
	runIds: string[],
	lookback: string,
	bucket: Pick<R2Bucket, "get"> | undefined,
): Promise<Map<string, number>> {
	const counts = new Map<string, number>();
	if (runIds.length === 0) return counts;

	const read = (store: DbQueryClient) => {
		const artifacts = coreTable(store, d1SkillRunArtifacts);
		const postgres = coreStore(store) === "postgres";
		const timeline = postgres
			? (pgAlias(
					artifacts as unknown as PgTable,
					"email_timeline",
				) as unknown as typeof artifacts)
			: sqliteAlias(artifacts, "email_timeline");
		const receipt = postgres
			? sql`${timeline.contentInline}::jsonb`
			: timeline.contentInline;
		// The inline timeline identifies the call. The full receipt distinguishes
		// provider acceptance from a successful RPC that returned sent: false.
		return store
			.select({
				runId: artifacts.runId,
				path: artifacts.path,
				contentInline: artifacts.contentInline,
				contentR2Key: artifacts.contentR2Key,
			})
			.from(timeline)
			.innerJoin(
				artifacts,
				and(
					eq(artifacts.runId, timeline.runId),
					eq(artifacts.path, sql`substr(${timeline.path}, 10)`),
				),
			)
			.where(
				and(
					anyIds(store, timeline.runId, runIds),
					like(timeline.path, "timeline/%/calls/%.json"),
					eq(timeline.outcome, "success"),
					eq(artifacts.outcome, "success"),
					sql`coalesce(${jsonRead(store, receipt, ["ns"])}, ${jsonRead(store, receipt, ["namespace"])}) = 'tedi'`,
					inArray(
						sql`coalesce(${jsonRead(store, receipt, ["m"])}, ${jsonRead(store, receipt, ["method"])})`,
						TEDI_EMAIL_SEND_METHODS,
					),
				),
			);
	};
	const pages = (await readLogStores(db, read, { from: lookback })) ?? [
		await read(db),
	];
	const receipts = new Map(
		pages
			.reverse()
			.flat()
			.map((row) => [`${row.runId}/${row.path}`, row]),
	);
	const counted = new Set<string>();
	for (const chunk of chunkForBoundParams([...receipts.values()], 16)) {
		const sends = await Promise.all(
			chunk.map(async (row) => {
				const body =
					row.contentInline ??
					(row.contentR2Key
						? await (await bucket?.get(row.contentR2Key))?.text()
						: undefined);
				if (!body) return null;
				let receipt: unknown;
				try {
					receipt = JSON.parse(body);
				} catch {
					return null;
				}
				if (
					!isRecord(receipt) ||
					receipt.kind !== "workflow_mcp_call" ||
					receipt.namespace !== "tedi" ||
					typeof receipt.method !== "string" ||
					!TEDI_EMAIL_SEND_METHODS.includes(receipt.method) ||
					receipt.status !== "succeeded" ||
					!isRecord(receipt.response)
				)
					return null;
				const result = receipt.response.value;
				if (!isRecord(result) || result.ok !== true || result.sent !== true)
					return null;
				return {
					runId: row.runId,
					key:
						text(result.messageId) ?? text(result.emailMessageId) ?? row.path,
				};
			}),
		);
		for (const send of sends) {
			if (!send) continue;
			const key = `${send.runId}/${send.key}`;
			if (counted.has(key)) continue;
			counted.add(key);
			counts.set(send.runId, (counts.get(send.runId) ?? 0) + 1);
		}
	}
	return counts;
}
