import { and, asc, eq, isNull, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import {
	osWorkspaceResources as file,
	workspaceOutputIndex as index,
} from "../schema-pg/tables/workspaces";

const MOST_FILES = 20_000;

/**
 * `too_large`: past the size text is read from. `moved`: now in another
 * workspace than its upload, which search leaves out on purpose.
 */
type UploadGroup = "eligible" | "too_large" | "moved";

export interface UnsearchableUploadCount {
	[key: string]: string | number;
	type: string;
	group: UploadGroup;
	files: number;
	bytes: number;
	/** Files whose record holds no size; `bytes` leaves them out. */
	withoutSize: number;
	/** Files with an empty text on record, not none: some hold no words. */
	emptyText: number;
}

/**
 * One organization's active uploads that hold text search does not know yet,
 * from their stored records only. Names decide the type here and are not
 * returned.
 */
export async function countUnsearchableUploads(
	db: DbQueryClient,
	organizationId: string,
	/** What counts as readable is the API's rule; null leaves the file out. */
	readable: (
		name: string,
		mimeType: string,
	) => { type: string; maxBytes: number } | null,
): Promise<{ rows: UnsearchableUploadCount[]; complete: boolean }> {
	const uploads = await db
		.select({
			name: file.name,
			metadata: file.metadata,
			uploadedTo: sql<string>`${file.workspaceId}`.as("uploaded_to"),
			listedIn: index.workspaceId,
			text: index.bodySearchText,
		})
		.from(index)
		.innerJoin(
			file,
			and(
				eq(file.id, index.outputId),
				eq(file.organizationId, index.organizationId),
				eq(file.providerId, "tedix"),
				eq(file.resourceType, "file"),
				eq(file.status, "active"),
			),
		)
		.where(
			and(
				eq(index.organizationId, organizationId),
				eq(index.isCurrent, 1),
				eq(index.status, "active"),
				or(isNull(index.bodySearchText), eq(index.bodySearchText, "")),
			),
		)
		.orderBy(asc(index.sequence))
		.limit(MOST_FILES + 1);
	const counts = new Map<string, UnsearchableUploadCount>();
	for (const upload of uploads.slice(0, MOST_FILES)) {
		const { mimeType, size } = readMetadata(upload.metadata);
		const rule = readable(upload.name, mimeType);
		if (!rule) continue;
		const { type, maxBytes } = rule;
		const group: UploadGroup =
			upload.uploadedTo !== upload.listedIn
				? "moved"
				: size !== null && size > maxBytes
					? "too_large"
					: "eligible";
		const key = `${group}:${type}`;
		const count = counts.get(key) ?? {
			type,
			group,
			files: 0,
			bytes: 0,
			withoutSize: 0,
			emptyText: 0,
		};
		count.files++;
		count.bytes += size ?? 0;
		if (size === null) count.withoutSize++;
		if (upload.text === "") count.emptyText++;
		counts.set(key, count);
	}
	return {
		rows: [...counts.keys()].sort().map((key) => counts.get(key)!),
		complete: uploads.length <= MOST_FILES,
	};
}

function readMetadata(value: string): {
	mimeType: string;
	size: number | null;
} {
	let parsed: { mimeType?: unknown; size?: unknown } | null = null;
	try {
		parsed = JSON.parse(value);
	} catch {
		// Counted by its name, without a size.
	}
	return {
		mimeType: typeof parsed?.mimeType === "string" ? parsed.mimeType : "",
		size: typeof parsed?.size === "number" ? parsed.size : null,
	};
}
