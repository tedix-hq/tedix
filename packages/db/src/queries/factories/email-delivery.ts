import { isRecord } from "@tedix/api-contract/utils/is-record";
import { and, eq, inArray, like, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { alias as sqliteAlias } from "drizzle-orm/sqlite-core";
import { pgTextArray } from "../../core-store/pg-sql";
import { getLogStores } from "../../log-stores";
import type { DbQueryClient } from "../../query-client";
import { skillRunArtifacts } from "../../schema-pg/tables/skills";
import { skillRunArtifacts as logArtifacts } from "../../schema/cognitive";
import { chunkForBoundParams } from "../../utils/batch";
import { overlappingLogPartitions } from "../../utils/log-store";

const text = (value: unknown): string | null =>
	typeof value === "string" && value.length > 0 ? value : null;

// The tedi email tool was renamed from email_send to send_tedi_email. Stored
// workflows can still declare email_send: the skill-runtime bridge calls the
// new tool, but its receipt keeps the declared method name.
const TEDI_EMAIL_SEND_METHODS = ["send_tedi_email", "email_send"];

const pgTimeline = alias(skillRunArtifacts, "email_timeline");
const logTimeline = sqliteAlias(logArtifacts, "email_timeline");

function readEmailReceipts(
	db: DbQueryClient,
	artifacts: typeof skillRunArtifacts | typeof logArtifacts,
	timeline: typeof pgTimeline | typeof logTimeline,
	runFilter: SQL,
	namespace: SQL,
	method: SQL,
) {
	// The timeline identifies the call; the full receipt says whether it sent.
	return db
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
				runFilter,
				like(timeline.path, "timeline/%/calls/%.json"),
				eq(timeline.outcome, "success"),
				eq(artifacts.outcome, "success"),
				eq(namespace, "tedi"),
				inArray(method, TEDI_EMAIL_SEND_METHODS),
			),
		);
}

export async function countFactoryEmailSends(
	db: DbQueryClient,
	runIds: string[],
	lookback: string,
	bucket: Pick<R2Bucket, "get"> | undefined,
): Promise<Map<string, number>> {
	const counts = new Map<string, number>();
	if (runIds.length === 0) return counts;

	const stores = getLogStores(db);
	const logs = await overlappingLogPartitions(stores?.partitions ?? [], {
		from: lookback,
	});
	const receipt = sql`${pgTimeline.contentInline}::jsonb`;
	const pages = await Promise.all([
		readEmailReceipts(
			stores?.main ?? db,
			skillRunArtifacts,
			pgTimeline,
			sql`${pgTimeline.runId} = ANY(${pgTextArray(runIds)}::text[])`,
			sql`coalesce(${receipt} ->> 'ns', ${receipt} ->> 'namespace')`,
			sql`coalesce(${receipt} ->> 'm', ${receipt} ->> 'method')`,
		),
		...logs.map((store) =>
			readEmailReceipts(
				store,
				logArtifacts,
				logTimeline,
				sql`${logTimeline.runId} IN (SELECT value FROM json_each(${JSON.stringify(runIds)}))`,
				sql`coalesce(json_extract(${logTimeline.contentInline}, '$.ns'), json_extract(${logTimeline.contentInline}, '$.namespace'))`,
				sql`coalesce(json_extract(${logTimeline.contentInline}, '$.m'), json_extract(${logTimeline.contentInline}, '$.method'))`,
			),
		),
	]);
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
