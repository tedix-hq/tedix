import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, isNull } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { DbClient as Database } from "../../client";
import { batchNonEmpty } from "../../utils/batch";
import { catalogTables } from "./catalog-tables";

/**
 * Sync MCP resources for a catalog app (from scan results)
 */
export async function syncCatalogMcpResources(
	db: Database,
	catalogAppId: string,
	resources: Array<{
		uri: string;
		name?: string;
		title?: string;
		description?: string;
		mimeType?: string;
		icons?: Array<{
			src: string;
			mimeType?: string;
			sizes?: string[];
			theme?: "light" | "dark";
		}>;
		annotations?: {
			audience?: string[];
			priority?: number;
			lastModified?: string;
		};
		_meta?: Record<string, JsonValue>;
	}>,
): Promise<{ added: number; updated: number; removed: number }> {
	const { appCatalogMcpResources } = catalogTables(db);
	const now = new Date().toISOString();
	let added = 0;
	let updated = 0;
	let removed = 0;

	const existing = await db
		.select()
		.from(appCatalogMcpResources)
		.where(
			and(
				eq(appCatalogMcpResources.catalogAppId, catalogAppId),
				isNull(appCatalogMcpResources.removedAt),
			),
		);
	const existingUris = new Set(existing.map((r) => r.uri));
	const incomingUris = new Set(resources.map((r) => r.uri));

	const writes: BatchItem<"sqlite">[] = resources.map((res) =>
		db
			.insert(appCatalogMcpResources)
			.values({
				id: crypto.randomUUID(),
				catalogAppId,
				uri: res.uri,
				name: res.name ?? null,
				title: res.title ?? null,
				description: res.description ?? null,
				mimeType: res.mimeType ?? null,
				icons: res.icons ?? null,
				annotations: res.annotations ?? null,
				meta: res._meta ?? null,
				detectedAt: now,
				lastSeenAt: now,
				removedAt: null,
			})
			.onConflictDoUpdate({
				target: [
					appCatalogMcpResources.catalogAppId,
					appCatalogMcpResources.uri,
				],
				set: {
					name: res.name ?? null,
					title: res.title ?? null,
					description: res.description ?? null,
					mimeType: res.mimeType ?? null,
					icons: res.icons ?? null,
					annotations: res.annotations ?? null,
					meta: res._meta ?? null,
					lastSeenAt: now,
					removedAt: null,
				},
			}),
	);
	for (const res of resources) {
		if (!existingUris.has(res.uri)) added++;
		else updated++;
	}

	const removedWrites: BatchItem<"sqlite">[] = existing
		.filter((ex) => !incomingUris.has(ex.uri))
		.map((ex) =>
			db
				.update(appCatalogMcpResources)
				.set({ removedAt: now })
				.where(eq(appCatalogMcpResources.id, ex.id)),
		);
	removed = removedWrites.length;

	const batch = [...writes, ...removedWrites];
	if (batch.length > 0) {
		await db.batch(batchNonEmpty(batch));
	}

	return { added, updated, removed };
}

/**
 * Sync MCP resource templates for a catalog app (from scan results)
 */
export async function syncCatalogMcpResourceTemplates(
	db: Database,
	catalogAppId: string,
	templates: Array<{
		name: string;
		title?: string;
		uriTemplate: string;
		description?: string;
		mimeType?: string;
		icons?: Array<{
			src: string;
			mimeType?: string;
			sizes?: string[];
			theme?: "light" | "dark";
		}>;
		annotations?: {
			audience?: string[];
			priority?: number;
			lastModified?: string;
		};
		_meta?: Record<string, JsonValue>;
	}>,
): Promise<{ added: number; updated: number; removed: number }> {
	const { appCatalogMcpResourceTemplates } = catalogTables(db);
	const now = new Date().toISOString();
	let added = 0;
	let updated = 0;
	let removed = 0;

	const existing = await db
		.select()
		.from(appCatalogMcpResourceTemplates)
		.where(
			and(
				eq(appCatalogMcpResourceTemplates.catalogAppId, catalogAppId),
				isNull(appCatalogMcpResourceTemplates.removedAt),
			),
		);
	const existingNames = new Set(existing.map((t) => t.name));
	const incomingNames = new Set(templates.map((t) => t.name));

	const writes: BatchItem<"sqlite">[] = templates.map((tpl) =>
		db
			.insert(appCatalogMcpResourceTemplates)
			.values({
				id: crypto.randomUUID(),
				catalogAppId,
				name: tpl.name,
				title: tpl.title ?? null,
				uriTemplate: tpl.uriTemplate,
				description: tpl.description ?? null,
				mimeType: tpl.mimeType ?? null,
				icons: tpl.icons ?? null,
				annotations: tpl.annotations ?? null,
				meta: tpl._meta ?? null,
				detectedAt: now,
				lastSeenAt: now,
				removedAt: null,
			})
			.onConflictDoUpdate({
				target: [
					appCatalogMcpResourceTemplates.catalogAppId,
					appCatalogMcpResourceTemplates.name,
				],
				set: {
					title: tpl.title ?? null,
					uriTemplate: tpl.uriTemplate,
					description: tpl.description ?? null,
					mimeType: tpl.mimeType ?? null,
					icons: tpl.icons ?? null,
					annotations: tpl.annotations ?? null,
					meta: tpl._meta ?? null,
					lastSeenAt: now,
					removedAt: null,
				},
			}),
	);
	for (const tpl of templates) {
		if (!existingNames.has(tpl.name)) added++;
		else updated++;
	}

	const removedWrites: BatchItem<"sqlite">[] = existing
		.filter((ex) => !incomingNames.has(ex.name))
		.map((ex) =>
			db
				.update(appCatalogMcpResourceTemplates)
				.set({ removedAt: now })
				.where(eq(appCatalogMcpResourceTemplates.id, ex.id)),
		);
	removed = removedWrites.length;

	const batch = [...writes, ...removedWrites];
	if (batch.length > 0) {
		await db.batch(batchNonEmpty(batch));
	}

	return { added, updated, removed };
}

/**
 * Sync MCP prompts for a catalog app (from scan results)
 */
export async function syncCatalogMcpPrompts(
	db: Database,
	catalogAppId: string,
	prompts: Array<{
		name: string;
		title?: string;
		description?: string;
		arguments?: Array<{
			name: string;
			description?: string;
			required?: boolean;
		}>;
		icons?: Array<{
			src: string;
			mimeType?: string;
			sizes?: string[];
			theme?: "light" | "dark";
		}>;
		annotations?: {
			audience?: string[];
			priority?: number;
			lastModified?: string;
		};
		_meta?: Record<string, JsonValue>;
	}>,
): Promise<{ added: number; updated: number; removed: number }> {
	const { appCatalogMcpPrompts } = catalogTables(db);
	const now = new Date().toISOString();
	let added = 0;
	let updated = 0;
	let removed = 0;

	const existing = await db
		.select()
		.from(appCatalogMcpPrompts)
		.where(
			and(
				eq(appCatalogMcpPrompts.catalogAppId, catalogAppId),
				isNull(appCatalogMcpPrompts.removedAt),
			),
		);
	const existingNames = new Set(existing.map((p) => p.promptName));
	const incomingNames = new Set(prompts.map((p) => p.name));

	const writes: BatchItem<"sqlite">[] = prompts.map((prompt) =>
		db
			.insert(appCatalogMcpPrompts)
			.values({
				id: crypto.randomUUID(),
				catalogAppId,
				promptName: prompt.name,
				title: prompt.title ?? null,
				description: prompt.description ?? null,
				arguments: prompt.arguments ?? null,
				icons: prompt.icons ?? null,
				annotations: prompt.annotations ?? null,
				meta: prompt._meta ?? null,
				detectedAt: now,
				lastSeenAt: now,
				removedAt: null,
			})
			.onConflictDoUpdate({
				target: [
					appCatalogMcpPrompts.catalogAppId,
					appCatalogMcpPrompts.promptName,
				],
				set: {
					title: prompt.title ?? null,
					description: prompt.description ?? null,
					arguments: prompt.arguments ?? null,
					icons: prompt.icons ?? null,
					annotations: prompt.annotations ?? null,
					meta: prompt._meta ?? null,
					lastSeenAt: now,
					removedAt: null,
				},
			}),
	);
	for (const prompt of prompts) {
		if (!existingNames.has(prompt.name)) added++;
		else updated++;
	}

	const removedWrites: BatchItem<"sqlite">[] = existing
		.filter((ex) => !incomingNames.has(ex.promptName))
		.map((ex) =>
			db
				.update(appCatalogMcpPrompts)
				.set({ removedAt: now })
				.where(eq(appCatalogMcpPrompts.id, ex.id)),
		);
	removed = removedWrites.length;

	const batch = [...writes, ...removedWrites];
	if (batch.length > 0) {
		await db.batch(batchNonEmpty(batch));
	}

	return { added, updated, removed };
}
