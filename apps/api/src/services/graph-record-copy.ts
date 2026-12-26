/// <reference path="../../worker-configuration.d.ts" />

import { sha256Hex } from "@tedix/worker-kit/crypto";
import * as z from "zod";
import {
	type GraphRecordCopy,
	readGraphRecordCopies,
} from "../integrations/graph-record-reads";
import { createError, ErrorCodes } from "../rpc/orpc";
import { graphFactCopyPrefix } from "./graph-fact-copy-prefix";

/** The private file of records copied out of the graph, for facts or decisions. */

type CopyKind = "fact" | "decision";

/** The name the file lists its records under. */
const FIELDS = { fact: "facts", decision: "decisions" } as const;

const RecordsSchema = z.array(
	z.object({
		id: z.string(),
		properties: z.record(z.string(), z.unknown()),
		relationships: z.array(
			z.object({
				graphId: z.string(),
				type: z.string(),
				direction: z.enum(["outgoing", "incoming"]),
				properties: z.record(z.string(), z.unknown()),
				other: z.object({
					labels: z.array(z.string()),
					id: z.string().nullable(),
				}),
			}),
		),
	}),
) satisfies z.ZodType<GraphRecordCopy[]>;

const SavedCopySchema = z.object({
	version: z.literal(1),
	organizationId: z.string(),
	facts: RecordsSchema.optional(),
	decisions: RecordsSchema.optional(),
});

/** Copy the named records out of the graph. Changes no database. */
export async function saveGraphRecords(input: {
	env: CloudflareEnv;
	organizationId: string;
	kind: CopyKind;
	ids: string[];
	/** The properties a restore reads, to report which ones are empty. */
	properties: string[];
}) {
	const { env, organizationId, kind } = input;
	const ids = [...new Set(input.ids)];
	const records = await readGraphRecordCopies(env, {
		organizationId,
		kind,
		ids,
	});
	const found = new Set(records.map((record) => record.id));

	const relationshipTypes = new Map<string, string>();
	const emptyProperties: Record<string, number> = {};
	for (const record of records) {
		for (const link of record.relationships)
			relationshipTypes.set(link.graphId, link.type);
		for (const name of input.properties)
			if ((record.properties[name] ?? "") === "")
				emptyProperties[name] = (emptyProperties[name] ?? 0) + 1;
	}
	const relationshipCounts: Record<string, number> = {};
	for (const type of relationshipTypes.values())
		relationshipCounts[type] = (relationshipCounts[type] ?? 0) + 1;

	return {
		object:
			records.length > 0
				? await writeCopy(env.R2_BUCKET, organizationId, kind, records)
				: null,
		found: [...found],
		notFound: ids.filter((id) => !found.has(id)),
		relationshipCounts,
		emptyProperties,
	};
}

/** The key holds the hash, so a second save of the same records finds its copy. */
async function writeCopy(
	bucket: R2Bucket,
	organizationId: string,
	kind: CopyKind,
	records: GraphRecordCopy[],
) {
	const body = new TextEncoder().encode(
		JSON.stringify({
			version: 1,
			organizationId,
			[FIELDS[kind]]: records,
		}),
	);
	const sha256 = await sha256Hex(body);
	const key = `${graphFactCopyPrefix(organizationId)}${sha256}.json`;
	const written = await bucket.put(key, body, {
		httpMetadata: { contentType: "application/json" },
		onlyIf: { etagDoesNotMatch: "*" },
		sha256,
	});
	await readGraphRecordCopy(bucket, {
		organizationId,
		kind,
		objectKey: key,
		sha256,
	});
	return { key, sha256, bytes: body.byteLength, created: written !== null };
}

export async function readGraphRecordCopy(
	bucket: R2Bucket,
	input: {
		organizationId: string;
		kind: CopyKind;
		objectKey: string;
		sha256: string;
	},
): Promise<GraphRecordCopy[]> {
	if (!input.objectKey.startsWith(graphFactCopyPrefix(input.organizationId)))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The object key is not a saved copy of this organization",
		);
	const object = await bucket.get(input.objectKey);
	if (!object)
		throw createError(ErrorCodes.NOT_FOUND, "The saved copy does not exist");
	const body = await object.arrayBuffer();
	if ((await sha256Hex(body)) !== input.sha256)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"The saved copy does not match this SHA-256",
		);
	const copy = SavedCopySchema.safeParse(
		JSON.parse(new TextDecoder().decode(body)),
	);
	const records = copy.data?.[FIELDS[input.kind]];
	if (!records || copy.data?.organizationId !== input.organizationId)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`The file is not a saved copy of this organization's ${FIELDS[input.kind]}`,
		);
	return records;
}
