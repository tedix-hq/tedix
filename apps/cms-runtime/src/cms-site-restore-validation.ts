import { getCmsRestoreFenceState } from "@tedix/db/queries/cms-restore-fences/fences";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { readRecoveryAuthority } from "./cms-recovery-authority";
import type {
	CmsRecoveryManifest,
	CmsRecoveryManifestV2,
} from "./cms-recovery-manifest";
import type {
	CmsSiteRestoreIdentity,
	CmsSiteRestoreReceipt,
} from "./cms-site-restore-receipt";
import { cmsDb } from "./core-store";
import type { Env } from "./env";

export interface CmsSiteRestoreStub {
	closeCmsSiteRestoreFence(input: CmsSiteRestoreIdentity): Promise<boolean>;
	captureRecoverySnapshot(): Promise<{
		bookmark: string;
		databaseDigest: string;
	} | null>;
	scheduleCmsSiteRestore(
		input: CmsSiteRestoreIdentity & {
			bookmark: string;
			expectedDatabaseDigest: string;
			direction: "target" | "undo";
		},
	): Promise<{ undoBookmark: string }>;
	restartCmsSiteRestore(
		input: CmsSiteRestoreIdentity & {
			direction: "target" | "undo";
		},
	): Promise<void>;
}

export function restoreStub(env: Env, slug: string): CmsSiteRestoreStub {
	return durableObjectStubByName(
		env.DB_DO,
		env,
		slug,
	) as unknown as CmsSiteRestoreStub;
}

export function requireV2(
	value: CmsRecoveryManifest,
): asserts value is CmsRecoveryManifestV2 {
	if (value.version !== 2)
		throw new Error("CMS restore requires a verified v2 capture");
}

export function sameBundle(
	a: { version: number; etag: string },
	b: { version: number; etag: string },
): boolean {
	return a.version === b.version && a.etag === b.etag;
}

export async function assertBundle(
	env: Env,
	receipt: CmsSiteRestoreReceipt,
): Promise<void> {
	const current = await readRecoveryAuthority(env, receipt.slug);
	if (
		current?.siteId !== receipt.siteId ||
		!sameBundle(current.bundle, receipt.bundle)
	)
		throw new Error("CMS restore active site or bundle changed");
}

export async function assertExactFence(
	env: Env,
	identity: CmsSiteRestoreIdentity,
): Promise<void> {
	const state = await getCmsRestoreFenceState(cmsDb(env), identity);
	if (
		state.fence?.generation !== identity.generation ||
		state.fence.captureId !== identity.captureId ||
		state.fence.restoreEpoch === null
	)
		throw new Error("CMS restore exact fence unavailable");
}
