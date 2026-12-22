import { durableObjectIdFromName } from "@tedix/worker-kit/durable-objects";
import type { CmsSiteDrillProof } from "./cms-site-drill-database";
import {
	readSiteDrillIdentity,
	type CmsSiteDrillIdentity,
} from "./cms-site-drill-identity";
import type { EmDashDB } from "./emdash-db";
import type { Env } from "./env";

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

export async function siteDrill(
	object: EmDashContext,
): Promise<CmsSiteDrillIdentity> {
	const drill = await readSiteDrillIdentity(object.env.RECOVERY_STORAGE);
	if (!drill) throw new Error("CMS site restore drill is not configured");
	if (
		object.ctx.id.toString() !==
		durableObjectIdFromName(object.env.DB_DO, object.env, drill.slug).toString()
	)
		throw new Error("CMS site restore drill object identity mismatch");
	return drill;
}

export function siteDrillPrimary(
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

export function siteDrillSentinel(object: EmDashContext): "absent" | "after" {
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
