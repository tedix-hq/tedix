import type { CmsDatabase } from "@tedix/db/queries/cms-control-plane";
import { themeReleaseSchema, type ThemeRelease } from "./theme-release";
import type { CmsSandbox } from "../sandbox";
import {
	activateTenantBundleVersion,
	listTenantBundleVersions,
} from "@tedix/provisioning/cms";
import type { CmsHumanAuthorityCarry } from "@tedix/provisioning/cms-human-auth";
import {
	buildSurfaceUrl,
	platformDomainForEnvironment,
} from "@tedix/tenant-directory";
import { withCmsSiteRestorePermit } from "./cms-restore-permit";

function cmsTenantUrl(orgSlug: string, environment: string): string {
	const url = buildSurfaceUrl("cms", orgSlug, {
		platformDomain: platformDomainForEnvironment(environment),
	});
	if (!url) throw new Error("CMS organization slug is required");
	return url;
}

export interface DeployConfig {
	environment: "production" | "staging" | "development";
}

export interface DeployContext {
	config: DeployConfig;
	sandbox: CmsSandbox;
	bundlesBucket: R2Bucket;
	platformDb: CmsDatabase;
}

export async function rollback(
	ctx: DeployContext,
	orgSlug: string,
	version: number,
): Promise<{ url: string; humanAuthority: CmsHumanAuthorityCarry }> {
	return withCmsSiteRestorePermit(ctx.platformDb, orgSlug, async () => {
		const result = await activateTenantBundleVersion(
			{ bundlesBucket: ctx.bundlesBucket, platformDb: ctx.platformDb },
			orgSlug,
			version,
		);
		if (!result.success) {
			throw new Error(`Rollback failed: ${result.error}`);
		}

		return {
			url: cmsTenantUrl(orgSlug, ctx.config.environment),
			humanAuthority: result.humanAuthority ?? "unchanged",
		};
	});
}

export async function listVersions(
	bundlesBucket: R2Bucket,
	platformDb: CmsDatabase,
	orgSlug: string,
): Promise<
	Array<{
		version: number;
		active: boolean;
		deployedAt: string | null;
		promptSummary: string | null;
		release: ThemeRelease | null;
		sourceRevision:
			| import("@tedix/provisioning/cms").TenantBundleSourceRevision
			| null;
	}>
> {
	const versions = await listTenantBundleVersions(
		{ bundlesBucket, platformDb },
		orgSlug,
	);
	return Promise.all(
		versions.map(async (v) => {
			const object = await bundlesBucket.get(
				`${orgSlug}/v${v.version}/theme-release.json`,
			);
			return {
				version: v.version,
				active: v.isActive,
				deployedAt: v.deployedAt,
				promptSummary: v.summary,
				sourceRevision: v.sourceRevision,
				release: object ? themeReleaseSchema.parse(await object.json()) : null,
			};
		}),
	);
}
