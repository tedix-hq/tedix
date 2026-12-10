import { expect, it } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { apps } from "../schema/apps";
import { organizations } from "../schema/organizations";
import { createMigratedStore } from "../test/migrated-stores";
import {
	createContentSource,
	deleteContentSource,
	listContentSourceDocumentsByObjectKeys,
	updateContentSourceDocumentProjection,
	upsertContentSourceDocument,
} from "./content-sources";

it.each(["d1", "postgres"] as const)(
	"fences app content and resets stale search projections on %s",
	async (store) => {
		const { db, close } = await createMigratedStore(store);
		try {
			await db.insert(coreTable(db, organizations)).values({
				id: "org-1",
				name: "Example",
				slug: "example",
			});
			await db.insert(coreTable(db, apps)).values(
				["app-1", "app-2"].map((id) => ({
					id,
					organizationId: "org-1",
					name: id,
					slug: id,
				})),
			);
			await createContentSource(db, {
				id: "source",
				appId: "app-1",
				sourceType: "website",
				sourceUrl: "https://example.test/docs",
			});
			expect(await deleteContentSource(db, "source", "app-2")).toBe(false);

			const document = {
				id: "doc-1",
				appId: "app-1",
				sourceId: null,
				canonicalUrl: "https://example.test/docs",
				sourceRevision: "first",
				visibility: "private" as const,
				objectKey: "sources/docs.md",
				digest: "first",
				title: "Docs",
				contentType: "docs",
			};
			await upsertContentSourceDocument(db, document);
			await updateContentSourceDocumentProjection(db, document.id, {
				aiSearchItemId: "item-1",
				aiSearchStatus: "completed",
			});
			const updated = await upsertContentSourceDocument(db, {
				...document,
				id: "replacement",
				sourceRevision: "second",
				digest: "second",
			});
			expect(updated).toMatchObject({
				id: document.id,
				digest: "second",
				aiSearchItemId: null,
				aiSearchStatus: "pending",
			});
			await upsertContentSourceDocument(db, {
				...document,
				id: "doc-2",
				appId: "app-2",
			});
			expect(
				(
					await listContentSourceDocumentsByObjectKeys(db, "app-1", [
						document.objectKey,
					])
				).map(({ id }) => id),
			).toEqual([document.id]);
			expect(await deleteContentSource(db, "source", "app-1")).toBe(true);
		} finally {
			await close();
		}
	},
	30_000,
);
