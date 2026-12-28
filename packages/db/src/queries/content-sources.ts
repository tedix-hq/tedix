/**
 * Content Sources Queries
 * CRUD operations for the content_sources table
 */

import { and, desc, eq, sql } from "drizzle-orm";
import { pgTextArray } from "../core-store/pg-sql";
import type { DbQueryClient } from "../query-client";
import { apps } from "../schema-pg/tables/access";
import {
	contentSourceDocuments,
	contentSources,
} from "../schema-pg/tables/cms";
import { prefixedColumns } from "../utils/select";

type App = typeof apps.$inferSelect;
type ContentSource = typeof contentSources.$inferSelect;
type NewContentSource = typeof contentSources.$inferInsert;
type ContentSourceDocument = typeof contentSourceDocuments.$inferSelect;
type NewContentSourceDocument = typeof contentSourceDocuments.$inferInsert;

type AppWithContentSources = Pick<App, "id" | "name" | "slug" | "metadata"> & {
	sources: ContentSource[];
};

export async function listAppsWithContentSources(
	db: DbQueryClient,
	appId?: string,
): Promise<AppWithContentSources[]> {
	const rows = await db
		.select({
			app: {
				id: apps.id,
				name: apps.name,
				slug: apps.slug,
				metadata: apps.metadata,
			},
			source: prefixedColumns(contentSources, "source"),
		})
		.from(contentSources)
		.innerJoin(apps, eq(contentSources.appId, apps.id))
		.where(appId ? eq(contentSources.appId, appId) : undefined)
		.orderBy(contentSources.appId, desc(contentSources.createdAt));

	const byApp = new Map<string, AppWithContentSources>();
	for (const { app, source } of rows) {
		const existing = byApp.get(app.id);
		if (existing) {
			existing.sources.push(source);
		} else {
			byApp.set(app.id, { ...app, sources: [source] });
		}
	}
	return [...byApp.values()];
}

/**
 * List all content sources for an app
 */
export async function listContentSources(
	db: DbQueryClient,
	appId: string,
): Promise<ContentSource[]> {
	return db
		.select()
		.from(contentSources)
		.where(eq(contentSources.appId, appId))
		.orderBy(desc(contentSources.createdAt));
}

/**
 * Get a single content source by ID
 */
export async function getContentSource(
	db: DbQueryClient,
	sourceId: string,
): Promise<ContentSource | undefined> {
	const rows = await db
		.select()
		.from(contentSources)
		.where(eq(contentSources.id, sourceId))
		.limit(1);
	return rows[0];
}

/**
 * Create a new content source
 */
export async function createContentSource(
	db: DbQueryClient,
	source: NewContentSource,
): Promise<ContentSource> {
	const [result] = await db.insert(contentSources).values(source).returning();
	return result!;
}

/**
 * Delete a content source
 */
export async function deleteContentSource(
	db: DbQueryClient,
	sourceId: string,
	appId: string,
): Promise<boolean> {
	const deleted = await db
		.delete(contentSources)
		.where(
			and(eq(contentSources.id, sourceId), eq(contentSources.appId, appId)),
		)
		.returning({ id: contentSources.id });
	return deleted.length > 0;
}

/**
 * Update ingestion status after a sync attempt
 */
export async function updateContentSourceIngestStatus(
	db: DbQueryClient,
	sourceId: string,
	status: {
		lastIngestStatus: "pending" | "success" | "failed" | "stale";
		documentCount?: number;
		lastError?: string | null;
	},
): Promise<void> {
	const now = new Date().toISOString();
	await db
		.update(contentSources)
		.set({
			lastIngestStatus: status.lastIngestStatus,
			...(status.documentCount !== undefined && {
				documentCount: status.documentCount,
			}),
			...(status.lastError !== undefined && { lastError: status.lastError }),
			...(status.lastIngestStatus === "success" && { lastIngestedAt: now }),
			updatedAt: now,
		})
		.where(eq(contentSources.id, sourceId));
}

export async function upsertContentSourceDocument(
	db: DbQueryClient,
	document: NewContentSourceDocument,
): Promise<ContentSourceDocument> {
	const now = new Date().toISOString();
	const [saved] = await db
		.insert(contentSourceDocuments)
		.values(document)
		.onConflictDoUpdate({
			target: [
				contentSourceDocuments.appId,
				contentSourceDocuments.canonicalUrl,
			],
			set: {
				sourceId: document.sourceId,
				sourceRevision: document.sourceRevision,
				visibility: document.visibility,
				objectKey: document.objectKey,
				digest: document.digest,
				title: document.title,
				contentType: document.contentType,
				aiSearchItemId: null,
				aiSearchStatus: "pending",
				aiSearchError: null,
				updatedAt: now,
			},
		})
		.returning();

	if (!saved) throw new Error("Failed to upsert content source document");
	return saved;
}

export async function updateContentSourceDocumentProjection(
	db: DbQueryClient,
	documentId: string,
	projection: {
		aiSearchItemId?: string | null;
		aiSearchStatus: "pending" | "completed" | "failed";
		aiSearchError?: string | null;
	},
): Promise<void> {
	await db
		.update(contentSourceDocuments)
		.set({ ...projection, updatedAt: new Date().toISOString() })
		.where(eq(contentSourceDocuments.id, documentId));
}

export async function listContentSourceDocumentsByObjectKeys(
	db: DbQueryClient,
	appId: string,
	objectKeys: string[],
): Promise<ContentSourceDocument[]> {
	const uniqueKeys = [...new Set(objectKeys)];
	if (uniqueKeys.length === 0) return [];

	return db
		.select()
		.from(contentSourceDocuments)
		.where(
			and(
				eq(contentSourceDocuments.appId, appId),
				sql`${contentSourceDocuments.objectKey} = ANY(${pgTextArray(uniqueKeys)}::text[])`,
			),
		);
}
