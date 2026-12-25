import type { CmsDatabase } from "@tedix/db/queries/cms-control-plane/client";
import { NonRetryableError } from "cloudflare:workflows";
import type { CmsSandbox } from "../sandbox";
import { normalizeCmsTemplateSlug } from "../template-policy";
import type { AppBindings } from "../types";
import { CmsUnknownProcessOutcomeError } from "./cms-restore-permit";
import {
	createDeployAttemptWorkspace,
	removeDeployAttemptWorkspace,
} from "./deploy-attempt-workspace";
import { processFailureMessage, shellQuote } from "./deploy-build-process";
import { materializeEditableThemeSource } from "./source-provenance";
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

export async function createSourceWorkspace(
	sandbox: CmsSandbox,
	{
		env,
		jobId,
		orgSlug,
		sourceCommit,
		templateSlug,
	}: {
		env: AppBindings;
		jobId: string;
		orgSlug: string;
		sourceCommit?: string;
		templateSlug: string;
	},
) {
	const sourceRoot = sourceCommit
		? (`/workspace-templates/${normalizeCmsTemplateSlug(templateSlug)}` as const)
		: ("/workspace" as const);
	const attempt = await createDeployAttemptWorkspace(
		sandbox,
		jobId,
		sourceRoot,
	);
	try {
		// Sandbox-only themes retain their editable files from /workspace.
		// Add any absent marketing starter assets to the private copy.
		if (!sourceCommit && templateSlug !== DEFAULT_TEMPLATE_SLUG) {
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
			orgSlug,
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
