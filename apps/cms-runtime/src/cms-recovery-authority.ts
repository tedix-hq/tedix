import { cmsDb, cmsQueryDb } from "./core-store";
import { getCmsSiteBySlug } from "@tedix/db/queries/cms-sites/records";
import { listTenantBundles } from "@tedix/db/queries/tenant-bundles";
import type { Env } from "./env";

/** Fresh storage authority; recovery does not require a human Descope tenant. */
export async function readRecoveryAuthority(
	env: Pick<
		Env,
		"CORE_STORE" | "CORE_HYPERDRIVE" | "PLATFORM_DB" | "TENANT_BUNDLES"
	>,
	slug: string,
): Promise<{
	siteId: string;
	bundle: { version: number; etag: string };
} | null> {
	const [site, versions] = await Promise.all([
		getCmsSiteBySlug(cmsDb(env), slug),
		listTenantBundles(cmsQueryDb(env), slug),
	]);
	const active = versions.filter((version) => version.isActive);
	return site?.status === "active" && active.length === 1
		? {
				siteId: site.id,
				bundle: { version: active[0]!.version, etag: active[0]!.etag },
			}
		: null;
}
