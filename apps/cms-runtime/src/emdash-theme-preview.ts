import { durableObjectIdFromName } from "@tedix/worker-kit/durable-objects";
import {
	themePreviewSnapshot,
	THEME_PREVIEW_DATABASE_NAME,
} from "./theme-preview-sqlite";
import type { CmsRestoreFenceIdentity } from "./tenant-restore-permit-queries";
import type { EmDashContext } from "./emdash-site-drill-identity";
import type { DoQueryStatement, EmDashDBStub } from "./emdash-db";

/** A preview copy lives this long after its last request, capped by the candidate's expiry. */
const THEME_PREVIEW_DATABASE_TTL_MS = 30 * 60_000;

export async function captureThemePreviewSnapshot(
	storage: DurableObjectStorage,
	identity: CmsRestoreFenceIdentity,
	withPermit: (
		run: () => Promise<DoQueryStatement[]>,
	) => Promise<DoQueryStatement[]>,
): Promise<DoQueryStatement[]> {
	const primary = (storage as DurableObjectStorage & { primary?: EmDashDBStub })
		.primary;
	if (primary) return primary.captureThemePreviewSnapshot(identity);
	return withPermit(async () => themePreviewSnapshot(storage.sql));
}

function requireThemePreviewDatabase(object: EmDashContext, name: string) {
	if (
		!THEME_PREVIEW_DATABASE_NAME.test(name) ||
		object.ctx.id.toString() !==
			durableObjectIdFromName(object.env.DB_DO, object.env, name).toString()
	)
		throw new Error("Not a disposable theme preview database");
}

export function themePreviewCopyPresent(object: EmDashContext): boolean {
	return (
		object.ctx.storage.sql
			.exec(
				"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_tedix_theme_preview'",
			)
			.toArray().length > 0
	);
}

/** The marker row and the copied rows commit in one transaction, so two
 * first requests at once cannot double-load; live edits after the snapshot
 * stay invisible until the copy expires. */
export async function initializeThemePreviewDatabase(
	object: EmDashContext,
	name: string,
	statements: DoQueryStatement[],
): Promise<void> {
	requireThemePreviewDatabase(object, name);
	object.ctx.storage.transactionSync(() => {
		if (themePreviewCopyPresent(object)) return;
		object.ctx.storage.sql.exec("PRAGMA defer_foreign_keys = ON");
		for (const statement of statements)
			object.ctx.storage.sql.exec(
				statement.sql,
				...((statement.params ?? []) as SqlStorageValue[]),
			);
		object.ctx.storage.sql.exec(
			"CREATE TABLE _tedix_theme_preview (id INTEGER PRIMARY KEY)",
		);
	});
}

export async function themePreviewDatabaseInitialized(
	object: EmDashContext,
	name: string,
): Promise<boolean> {
	requireThemePreviewDatabase(object, name);
	return themePreviewCopyPresent(object);
}

/** Every preview request pushes expiry out, never past the candidate's own expiry. */
export async function touchThemePreviewDatabase(
	object: EmDashContext,
	name: string,
	expiresAt: number,
): Promise<void> {
	requireThemePreviewDatabase(object, name);
	await object.ctx.storage.setAlarm(
		Math.min(Date.now() + THEME_PREVIEW_DATABASE_TTL_MS, expiresAt),
	);
}

export async function deleteThemePreviewDatabase(
	object: EmDashContext,
	name: string,
): Promise<void> {
	requireThemePreviewDatabase(object, name);
	await object.ctx.storage.deleteAll();
	await object.ctx.storage.deleteAlarm();
}
