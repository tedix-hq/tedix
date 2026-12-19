import { durableObjectIdFromName } from "@tedix/worker-kit/durable-objects";
import { createHash } from "node:crypto";
import { readSiteDrillCapture } from "./cms-site-drill-capture";
import {
	insertSiteDrillSentinel,
	type CmsSiteDrillProof,
} from "./cms-site-drill-database";
import {
	readSiteDrillIdentity,
	type CmsSiteDrillIdentity,
} from "./cms-site-drill-identity";
import {
	readSiteDrillReceipt,
	writeSiteDrillReceipt,
} from "./cms-site-drill-receipt";
import { readRecoveryAuthority } from "./cms-recovery-authority";
import { type Env } from "./env";
import type { EmDashDB } from "./emdash-db";
import { digestCmsSiteSqlite } from "./emdash-digest";

export interface EmDashContext {
	ctx: DurableObjectState;
	env: Pick<
		Env,
		| "DB_DO"
		| "RECOVERY_STORAGE"
		| "CORE_STORE"
		| "CORE_HYPERDRIVE"
		| "PLATFORM_DB"
		| "TENANT_BUNDLES"
	>;
}

export interface CmsSiteDrillDigestProof extends CmsSiteDrillProof {
	databaseDigest: string;
	schedulerHeartbeatValue: string | null;
	schedulerHeartbeatRevision: string | null;
}

export function siteDrillEnv(env: unknown): EmDashContext["env"] {
	return env as EmDashContext["env"];
}

async function siteDrill(object: EmDashContext): Promise<CmsSiteDrillIdentity> {
	const drill = await readSiteDrillIdentity(object.env.RECOVERY_STORAGE);
	if (!drill) throw new Error("CMS site restore drill is not configured");
	if (
		object.ctx.id.toString() !==
		durableObjectIdFromName(object.env.DB_DO, object.env, drill.slug).toString()
	)
		throw new Error("CMS site restore drill object identity mismatch");
	return drill;
}

function siteDrillPrimary(
	object: EmDashContext,
):
	| Pick<
			EmDashDB,
			| "readSiteDrillProof"
			| "prepareSiteDrillMutation"
			| "scheduleSiteDrillRestore"
			| "restartSiteDrill"
			| "scheduleSiteDrillUndo"
			| "scheduleSiteDrillFinalRestore"
	  >
	| undefined {
	return (object.ctx.storage as DurableObjectStorage & { primary?: EmDashDB })
		.primary;
}

function siteDrillSentinel(object: EmDashContext): "absent" | "after" {
	const found = object.ctx.storage.sql
		.exec<{ name: string }>(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_tedix_cms_restore_drill'",
		)
		.toArray();
	if (!found.length) return "absent";
	const row = object.ctx.storage.sql
		.exec<{ state: string }>(
			"SELECT state FROM _tedix_cms_restore_drill WHERE id = 1",
		)
		.toArray()[0];
	if (row?.state !== "after")
		throw new Error("CMS site restore drill sentinel invalid");
	return "after";
}

/** Fixed-site SQL proof; every RPC checks the actual Durable Object id. */
export async function readSiteDrillProof(
	object: EmDashContext,
): Promise<CmsSiteDrillDigestProof> {
	await siteDrill(object);
	const primary = siteDrillPrimary(object);
	if (primary) return primary.readSiteDrillProof();
	const posts = object.ctx.storage.sql
		.exec<{ id: string; slug: string; status: string }>(
			"SELECT id, slug, status FROM ec_posts ORDER BY id",
		)
		.toArray();
	const post = posts.filter(
		(row) =>
			row.slug === "native-taxonomy-archive-proof" &&
			row.status === "published",
	);
	if (post.length !== 1 || !post[0]?.id)
		throw new Error("CMS site restore drill native post unavailable");
	const mediaKeys = object.ctx.storage.sql
		.exec<{ storage_key: string }>(
			"SELECT storage_key FROM media ORDER BY storage_key",
		)
		.toArray()
		.map((row) => row.storage_key);
	const heartbeat = object.ctx.storage.sql
		.exec<{ value: string; revision: string | null }>(
			"SELECT value, revision FROM options WHERE name = ?",
			"system:scheduler:last_completed_at",
		)
		.toArray()[0];
	const heartbeatValue = heartbeat
		? (JSON.parse(heartbeat.value) as unknown)
		: null;
	if (heartbeatValue !== null && typeof heartbeatValue !== "string")
		throw new Error("CMS site restore drill scheduler heartbeat invalid");
	const databaseDigest = digestCmsSiteSqlite(object.ctx.storage.sql);
	return {
		bookmark: await object.ctx.storage.getCurrentBookmark(),
		sentinel: siteDrillSentinel(object),
		post: post[0],
		postDigest: createHash("sha256")
			.update(JSON.stringify(posts))
			.digest("hex"),
		mediaKeys,
		databaseDigest,
		schedulerHeartbeatValue: heartbeatValue,
		schedulerHeartbeatRevision: heartbeat?.revision ?? null,
	};
}

export async function prepareSiteDrillMutation(
	object: EmDashContext,
): Promise<void> {
	const drill = await siteDrill(object);
	const primary = siteDrillPrimary(object);
	if (primary) return primary.prepareSiteDrillMutation();
	const env = object.env;
	const receipt = await readSiteDrillReceipt(env.RECOVERY_STORAGE, drill);
	if (receipt?.phase === "mutated" || receipt?.phase === "media-deleted")
		return;
	if (receipt?.phase !== "claimed")
		throw new Error("CMS site restore drill not claimed");
	const { manifest, records } = await readSiteDrillCapture(
		env.RECOVERY_STORAGE,
		drill,
	);
	const authority = await readRecoveryAuthority(env as Env, drill.slug);
	if (
		authority?.siteId !== drill.siteId ||
		authority.bundle.version !== manifest.bundle.version ||
		authority.bundle.etag !== manifest.bundle.etag ||
		!records.some(
			(record) =>
				record.key === receipt.mediaKey &&
				record.sha256 === receipt.mediaSha256,
		)
	)
		throw new Error("CMS site restore drill capture authority changed");
	const proof = await readSiteDrillProof(object);
	if (
		proof.post.id !== receipt.postId ||
		proof.post.status !== receipt.postStatus ||
		proof.postDigest !== receipt.postDigest ||
		!proof.mediaKeys.includes(receipt.mediaKey)
	)
		throw new Error("CMS site restore drill database changed before mutation");
	if (proof.sentinel === "after") {
		// The prior R2 receipt write may have failed after the exact SQL
		// sentinel committed. This reserved table identifies that partial step.
		await writeSiteDrillReceipt(env.RECOVERY_STORAGE, drill, {
			...receipt,
			phase: "mutated",
		});
		return;
	}
	// Bookmark values identify provider history, not SQLite content. The
	// full digest is synchronous with the sentinel insert, so a concurrent
	// request cannot write between this final comparison and the mutation.
	if (digestCmsSiteSqlite(object.ctx.storage.sql) !== receipt.databaseDigest)
		throw new Error("CMS site restore drill database drifted from capture");
	insertSiteDrillSentinel(object.ctx.storage);
	await writeSiteDrillReceipt(env.RECOVERY_STORAGE, drill, {
		...receipt,
		phase: "mutated",
	});
}

export async function scheduleSiteDrillRestore(
	object: EmDashContext,
): Promise<void> {
	const drill = await siteDrill(object);
	const primary = siteDrillPrimary(object);
	if (primary) return primary.scheduleSiteDrillRestore();
	const env = object.env;
	const receipt = await readSiteDrillReceipt(env.RECOVERY_STORAGE, drill);
	if (receipt?.phase === "restore-scheduled") return;
	if (receipt?.phase !== "media-deleted")
		throw new Error("CMS site restore drill media deletion not verified");
	if (siteDrillSentinel(object) !== "after")
		throw new Error("CMS site restore drill sentinel mutation unavailable");
	const { manifest } = await readSiteDrillCapture(env.RECOVERY_STORAGE, drill);
	const undoBookmark = await object.ctx.storage.onNextSessionRestoreBookmark(
		manifest.bookmark,
	);
	await writeSiteDrillReceipt(env.RECOVERY_STORAGE, drill, {
		...receipt,
		phase: "restore-scheduled",
		undoBookmark,
	});
}

export async function restartSiteDrill(object: EmDashContext): Promise<void> {
	const drill = await siteDrill(object);
	const primary = siteDrillPrimary(object);
	if (primary) return primary.restartSiteDrill();
	const receipt = await readSiteDrillReceipt(
		object.env.RECOVERY_STORAGE,
		drill,
	);
	if (!receipt) throw new Error("CMS site restore drill receipt missing");
	const sentinel = siteDrillSentinel(object);
	if (
		(receipt.phase === "restore-scheduled" && sentinel === "after") ||
		(receipt.phase === "undo-scheduled" && sentinel === "absent") ||
		(receipt.phase === "final-scheduled" && sentinel === "after")
	)
		object.ctx.abort();
}

export async function scheduleSiteDrillUndo(
	object: EmDashContext,
): Promise<void> {
	const drill = await siteDrill(object);
	const primary = siteDrillPrimary(object);
	if (primary) return primary.scheduleSiteDrillUndo();
	const env = object.env;
	const receipt = await readSiteDrillReceipt(env.RECOVERY_STORAGE, drill);
	if (receipt?.phase === "undo-scheduled") return;
	if (receipt?.phase !== "restored" || !receipt.undoBookmark)
		throw new Error("CMS site restore drill undo unavailable");
	if (siteDrillSentinel(object) !== "absent")
		throw new Error("CMS site restore drill restore not observed");
	const redoBookmark = await object.ctx.storage.onNextSessionRestoreBookmark(
		receipt.undoBookmark,
	);
	await writeSiteDrillReceipt(env.RECOVERY_STORAGE, drill, {
		...receipt,
		phase: "undo-scheduled",
		redoBookmark,
	});
}

export async function scheduleSiteDrillFinalRestore(
	object: EmDashContext,
): Promise<void> {
	const drill = await siteDrill(object);
	const primary = siteDrillPrimary(object);
	if (primary) return primary.scheduleSiteDrillFinalRestore();
	const env = object.env;
	const receipt = await readSiteDrillReceipt(env.RECOVERY_STORAGE, drill);
	if (receipt?.phase === "final-scheduled") return;
	if (receipt?.phase !== "undone" || !receipt.redoBookmark)
		throw new Error("CMS site restore drill final restore unavailable");
	if (siteDrillSentinel(object) !== "after")
		throw new Error("CMS site restore drill undo not observed");
	const { manifest } = await readSiteDrillCapture(env.RECOVERY_STORAGE, drill);
	const finalUndoBookmark =
		await object.ctx.storage.onNextSessionRestoreBookmark(manifest.bookmark);
	await writeSiteDrillReceipt(env.RECOVERY_STORAGE, drill, {
		...receipt,
		phase: "final-scheduled",
		finalUndoBookmark,
	});
}
