import type { CmsDatabase } from "@tedix/db/queries/cms-control-plane/client";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { listTenantBundleVersions } from "@tedix/provisioning/cms";
import { NonRetryableError } from "cloudflare:workflows";
import type { CmsSandbox } from "../sandbox";
import { normalizeCmsTemplateSlug } from "../template-policy";
import type { AppBindings } from "../types";
import {
	CmsUnknownProcessOutcomeError,
	type ExactCmsActiveSite,
} from "./cms-restore-permit";
import {
	createDeployAttemptWorkspace,
	removeDeployAttemptWorkspace,
} from "./deploy-attempt-workspace";
import { processFailureMessage, shellQuote } from "./deploy-build-process";
import { CmsDeployFailure } from "./deploy-failure";
import { activeVersionFailedHealthCheck } from "./deploy-status";
import {
	digestEditableThemeSource,
	materializeEditableThemeSource,
} from "./source-provenance";
import { getCmsTemplateSelection } from "./storage";
import { resyncTemplate } from "./template-sync";
import {
	themeArtifactRemote,
	themeArtifactRepoName,
} from "./theme-artifact-repo";

const WORKSPACE_TEMPLATES = "/workspace-templates";
const DEFAULT_TEMPLATE_SLUG = "tedix";

/**
 * Resolve the Site Builder starter slug for a tenant.
 *
 * Source of truth: the explicit `apps.metadata.blogConfig.templateSlug` (the
 * field provisioning writes), with `apps.metadata.templateSlug` as a secondary
 * explicit signal, then the default ("tedix").
 *
 * Unknown IDs fail before the build workspace is changed. Existing absent
 * metadata still selects the historical Tedix starter.
 */
export async function resolveTemplateSlug(
	db: CmsDatabase,
	orgSlug: string,
): Promise<string> {
	const row = await getCmsTemplateSelection(db, orgSlug);

	const raw =
		row?.blogTemplateSlug ?? row?.metaTemplateSlug ?? DEFAULT_TEMPLATE_SLUG;
	const requested =
		typeof raw === "string" && raw.trim() ? raw.trim() : DEFAULT_TEMPLATE_SLUG;

	return normalizeCmsTemplateSlug(requested);
}

async function restoreSourceCommit(
	env: AppBindings,
	sandbox: CmsSandbox,
	orgSlug: string,
	sourceCommit: string | undefined,
	templateSlug: string,
	workspace: string,
) {
	if (!sourceCommit) return;
	if (!env.ARTIFACTS) {
		throw new NonRetryableError(
			"sourceCommit requires the CMS Artifacts binding",
		);
	}
	const repo = await env.ARTIFACTS.get(themeArtifactRepoName(orgSlug));
	const token = await repo.createToken("read", 600);
	await materializeEditableThemeSource(sandbox, {
		remote: themeArtifactRemote(env.CF_ACCOUNT_ID, orgSlug),
		token: await token.plaintext,
		commit: sourceCommit,
		templateSlug,
		workspace,
	});
}

/** The live version was built from exactly this starter, so nothing customized is lost. */
async function liveThemeIsStarter(
	sandbox: CmsSandbox,
	env: AppBindings,
	slug: string,
	version: number,
	templateSlug: string,
	starter: string,
): Promise<boolean> {
	const live = (
		await listTenantBundleVersions(
			{ platformDb: coreQueryDb(env), bundlesBucket: env.BUNDLES_BUCKET },
			slug,
		)
	).find((entry) => entry.version === version)?.sourceRevision;
	if (live?.kind !== "editable_source_digest") return false;
	const source = await digestEditableThemeSource(
		sandbox,
		templateSlug,
		starter,
	);
	return source.digest === live.value;
}

/**
 * Where an attempt copies its source from. Every builder container starts with
 * the "tedix" starter in /workspace, and only the authoring tools switch it to
 * the site's own theme. An untouched one says nothing about this site: a new
 * site builds from its starter directly, and a customized live theme is never
 * replaced.
 */
async function resolveSourceRoot(
	sandbox: CmsSandbox,
	{
		env,
		site,
		sourceCommit,
		expectedActiveVersion,
		templateSlug,
	}: {
		env: AppBindings;
		site: ExactCmsActiveSite;
		sourceCommit?: string;
		expectedActiveVersion: number | null;
		templateSlug: string;
	},
) {
	const starter =
		`${WORKSPACE_TEMPLATES}/${normalizeCmsTemplateSlug(templateSlug)}` as const;
	if (sourceCommit) return starter;
	if ((await sandbox.getAuthoringWorkspaceState()) !== "pristine")
		return "/workspace" as const;
	if (
		expectedActiveVersion !== null &&
		!(await activeVersionFailedHealthCheck(
			env.SITE_BUILDER_STORAGE,
			site,
			expectedActiveVersion,
		)) &&
		!(await liveThemeIsStarter(
			sandbox,
			env,
			site.slug,
			expectedActiveVersion,
			templateSlug,
			starter,
		))
	)
		throw new CmsDeployFailure(
			"THEME_SOURCE_UNAVAILABLE",
			`The builder no longer holds the theme behind live v${expectedActiveVersion}; refusing to replace it with the starter`,
		);
	return starter;
}

export async function createSourceWorkspace(
	sandbox: CmsSandbox,
	{
		env,
		jobId,
		site,
		sourceCommit,
		expectedActiveVersion,
		templateSlug,
	}: {
		env: AppBindings;
		jobId: string;
		site: ExactCmsActiveSite;
		sourceCommit?: string;
		expectedActiveVersion: number | null;
		templateSlug: string;
	},
) {
	const sourceRoot = await resolveSourceRoot(sandbox, {
		env,
		site,
		sourceCommit,
		expectedActiveVersion,
		templateSlug,
	});
	const attempt = await createDeployAttemptWorkspace(
		sandbox,
		jobId,
		sourceRoot,
	);
	try {
		// Sandbox-only themes retain their editable files from /workspace.
		// Add any absent starter assets to the private copy.
		if (sourceRoot === "/workspace" && templateSlug !== DEFAULT_TEMPLATE_SLUG) {
			const overlay = await (
				await sandbox.exec([
					"bash",
					"-lc",
					`cp -an ${shellQuote(`${WORKSPACE_TEMPLATES}/${templateSlug}/.`)} ${shellQuote(`${attempt.path}/`)}`,
				])
			).output({ encoding: "utf8", maxBytes: 16 * 1024 * 1024 });
			if (overlay.timedOut) {
				throw new CmsUnknownProcessOutcomeError(
					"CMS template overlay outcome is unknown",
				);
			}
			if (
				overlay.exitCode !== 0 ||
				overlay.signal !== undefined ||
				overlay.truncated
			) {
				throw new Error(
					processFailureMessage(
						`Template overlay failed for "${templateSlug}": `,
						overlay.stderr || overlay.stdout,
					),
				);
			}
		}
		await restoreSourceCommit(
			env,
			sandbox,
			site.slug,
			sourceCommit,
			templateSlug,
			attempt.path,
		);
		const resync = await resyncTemplate(sandbox, {
			scope: "locked",
			templateSlug,
			workspace: attempt.path,
		});
		return { ...attempt, resync };
	} catch (error) {
		if (!(error instanceof CmsUnknownProcessOutcomeError)) {
			await removeDeployAttemptWorkspace(sandbox, attempt.path).catch(
				() => undefined,
			);
		}
		throw error;
	}
}
