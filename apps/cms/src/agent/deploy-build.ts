import { NonRetryableError } from "cloudflare:workflows";
import type { CmsSandbox } from "../sandbox";
import { normalizeCmsTemplateSlug } from "../template-policy";
import type { AppBindings } from "../types";
import {
	resolveCmsPrivacyBannerEnabled,
	runCmsSandboxBuildToCompletion,
} from "./build-runner";
import { CmsUnknownProcessOutcomeError } from "./cms-restore-permit";
import {
	clearDeployAttemptBuildOutput,
	createDeployAttemptWorkspace,
	removeDeployAttemptWorkspace,
} from "./deploy-attempt-workspace";
import { patchLocaleConfig } from "./deploy-locale-config";
import type { RecordDeployPhase } from "./deploy-status";
import {
	restoreNodeModulesBackup,
	saveNodeModulesBackup,
} from "./node-modules-backup";
import {
	type EditableThemeSource,
	materializeEditableThemeSource,
	requirePinnedEditableThemeSource,
} from "./source-provenance";
import { getCmsPublicBuildRoute, getCmsTemplateSelection } from "./storage";
import { resyncTemplate } from "./template-sync";
import {
	themeArtifactRemote,
	themeArtifactRepoName,
} from "./theme-artifact-repo";
import { platformThemeLock, platformThemeManifest } from "./theme-dependencies";
import { identifyThemeRelease } from "./theme-release";

const WORKSPACE_TEMPLATES = "/workspace-templates";
const DEFAULT_TEMPLATE_SLUG = "tedix";
export const CMS_BUILD_PREPARATION_BUDGET_MS = 5 * 60 * 1000;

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
	db: D1Database,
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

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

const MAX_FAILURE_MESSAGE_BYTES = 4 * 1024;

/** Builds `${prefix}${output}` within 4 KB, keeping the end of the output. */
export function processFailureMessage(prefix: string, output: string): string {
	const encoder = new TextEncoder();
	const prefixBytes = encoder.encode(prefix);
	const outputBytes = encoder.encode(output);
	if (prefixBytes.length + outputBytes.length <= MAX_FAILURE_MESSAGE_BYTES) {
		return prefix + output;
	}
	const marker = "…";
	const budget =
		MAX_FAILURE_MESSAGE_BYTES -
		prefixBytes.length -
		encoder.encode(marker).length;
	let start = Math.max(0, outputBytes.length - budget);
	// Skip UTF-8 continuation bytes so the tail decodes cleanly.
	while (((outputBytes[start] ?? 0) & 0xc0) === 0x80) {
		start++;
	}
	return `${prefix}${marker}${new TextDecoder().decode(outputBytes.subarray(start))}`;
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

export async function buildDeployAttempt({
	env,
	jobId,
	orgSlug,
	templateSlug,
	pinnedSource,
	getExecutionSandbox,
	prepareWorkspace,
	record,
}: {
	env: AppBindings;
	jobId: string;
	orgSlug: string;
	templateSlug: string;
	pinnedSource: EditableThemeSource;
	getExecutionSandbox: () => CmsSandbox;
	prepareWorkspace: (
		sandbox: CmsSandbox,
	) => ReturnType<typeof createSourceWorkspace>;
	record: RecordDeployPhase;
}) {
	const preparationStartedAt = Date.now();
	const sandbox = getExecutionSandbox();
	const attempt = await prepareWorkspace(sandbox);
	const attemptWorkspace = attempt.path;
	try {
		await clearDeployAttemptBuildOutput(sandbox, attemptWorkspace);
		const editableSource = await requirePinnedEditableThemeSource(
			sandbox,
			templateSlug,
			pinnedSource,
			(message) => new NonRetryableError(message),
			attemptWorkspace,
		);
		await record(
			"build-and-snapshot",
			"running",
			"Locked files resynced; editable theme source verified",
			{ templateSlug, sourceFileCount: editableSource.fileCount },
		);
		// Patch the org locale in this attempt's config only.
		const localePatch = await patchLocaleConfig(
			sandbox,
			env.DB,
			orgSlug,
			attemptWorkspace,
		);
		await record(
			"build-and-snapshot",
			"running",
			"Locale config prepared",
			localePatch,
		);
		const privacyBannerEnabled = await resolveCmsPrivacyBannerEnabled(
			env.DB,
			orgSlug,
		);
		await record(
			"build-and-snapshot",
			"running",
			"Privacy banner config prepared",
			{ privacyBannerEnabled },
		);
		await sandbox.writeFile(
			`${attemptWorkspace}/package.json`,
			platformThemeManifest(templateSlug),
		);
		await sandbox.writeFile(
			`${attemptWorkspace}/bun.lock`,
			platformThemeLock(templateSlug),
		);
		// Best-effort: restore a prior node_modules backup for this exact
		// template + dependency fingerprint so the install below becomes a
		// fast verification pass instead of a from-scratch resolve+download.
		// A miss (or any error) falls through to today's unmodified install
		// path — this can only speed a build up, never break one.
		const backupRestore = await restoreNodeModulesBackup(
			sandbox,
			env.SITE_BUILDER_STORAGE,
			templateSlug,
			attemptWorkspace,
		);
		await record(
			"build-and-snapshot",
			"running",
			backupRestore.hit
				? "node_modules restored from backup"
				: "no node_modules backup available",
			backupRestore,
		);

		const installExec = await (
			await sandbox.exec([
				"bash",
				"-lc",
				`cd ${shellQuote(attemptWorkspace)} && rm -f bun.lockb && bun install --no-progress`,
			])
		).output({ encoding: "utf8", maxBytes: 16 * 1024 * 1024 });
		if (installExec.timedOut) {
			throw new CmsUnknownProcessOutcomeError(
				"CMS dependency install outcome is unknown",
			);
		}
		if (
			installExec.exitCode !== 0 ||
			installExec.signal !== undefined ||
			installExec.truncated
		) {
			throw new Error(
				processFailureMessage(
					"Dependency install failed: ",
					installExec.stderr || installExec.stdout,
				),
			);
		}
		await record("build-and-snapshot", "running", "Dependencies refreshed");

		// Only populate the cache on a miss — a hit means an equivalent
		// backup already exists for this fingerprint, so re-snapshotting
		// would just burn a createBackup() call for no benefit.
		if (!backupRestore.hit && backupRestore.fingerprint) {
			const saved = await saveNodeModulesBackup(
				sandbox,
				env.SITE_BUILDER_STORAGE,
				templateSlug,
				backupRestore.fingerprint,
				attemptWorkspace,
			);
			await record(
				"build-and-snapshot",
				"running",
				saved
					? "node_modules backed up for future builds"
					: "node_modules backup skipped (best-effort save failed)",
			);
		}

		// Patch emprivacy: its metadata/fragment hooks resolve root-relative
		// policy URLs through ctx.url(). Some non-page native routes (notably
		// /robots.txt during deploy health checks) may not expose that helper.
		// Treat that as "no policy metadata for this route" instead of
		// throwing and taking the whole tenant bundle down.
		const emprivacyPatchExec = await (
			await sandbox.exec([
				"bash",
				"-lc",
				"node -e " +
					JSON.stringify(
						"const fs=require('fs');" +
							"const p=" +
							JSON.stringify(
								`${attemptWorkspace}/node_modules/emprivacy/dist/sandbox-entry.mjs`,
							) +
							";" +
							"let c=fs.readFileSync(p,'utf8');" +
							"if(c.includes('/* tedix ctx.url guard */')){process.stdout.write('[cms] emprivacy ctx.url patch already applied\\n');process.exit(0);}" +
							"const needle='function absolutePolicyHref(stored, ctx) {\\n\\tconst r = resolvePolicyHref(stored, ctx).trim();';" +
							'const replacement=\'function absolutePolicyHref(stored, ctx) {\\n\\t/* tedix ctx.url guard */\\n\\tlet r = "";\\n\\ttry {\\n\\t\\tr = resolvePolicyHref(stored, ctx).trim();\\n\\t} catch {\\n\\t\\tr = typeof stored === "string" ? stored.trim() : "";\\n\\t}\';' +
							"if(!c.includes(needle)){process.stderr.write('emprivacy patch: target not found\\n');process.exit(1);}" +
							"c=c.replace(needle,replacement);" +
							"fs.writeFileSync(p,c,'utf8');" +
							"process.stdout.write('[cms] emprivacy ctx.url patch applied\\n');",
					),
			])
		).output({ encoding: "utf8", maxBytes: 16 * 1024 * 1024 });
		if (emprivacyPatchExec.timedOut) {
			throw new CmsUnknownProcessOutcomeError(
				"CMS dependency patch outcome is unknown",
			);
		}
		if (
			emprivacyPatchExec.exitCode !== 0 ||
			emprivacyPatchExec.signal !== undefined ||
			emprivacyPatchExec.truncated
		) {
			throw new Error(
				processFailureMessage(
					"emprivacy patch failed: ",
					emprivacyPatchExec.stderr || emprivacyPatchExec.stdout,
				),
			);
		}
		await record(
			"build-and-snapshot",
			"running",
			"emprivacy route-context patch verified",
		);

		const workflowJobId = jobId.replace(/[^a-zA-Z0-9._-]/g, "-");
		const buildJobId =
			`${workflowJobId}-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`.slice(
				0,
				128,
			);
		const publicBuildRoute = await getCmsPublicBuildRoute(env.DB, orgSlug);
		if (!publicBuildRoute)
			throw new Error(`CMS site ${orgSlug} has no active public build route`);
		await record(
			"build-and-snapshot",
			"running",
			`Astro build job allocated: ${buildJobId}`,
		);
		// Every preparation operation, including the last status write,
		// must finish before the native process receives its full lifetime.
		// Cloudflare may interrupt an individual Sandbox RPC; this check
		// bounds the elapsed preparation between those calls.
		if (Date.now() - preparationStartedAt >= CMS_BUILD_PREPARATION_BUDGET_MS) {
			throw new Error(
				"CMS build preparation exceeded its budget; native build was not launched",
			);
		}
		const build = await runCmsSandboxBuildToCompletion(sandbox, {
			jobId: buildJobId,
			orgSlug,
			workspace: attemptWorkspace,
			...publicBuildRoute,
			privacyBannerEnabled,
			onProgress: (message) =>
				record(
					"build-and-snapshot",
					"running",
					`${message}: ${buildJobId}`,
				).catch(() => undefined),
		});
		if (build.status === "timeout") {
			throw new Error(
				`Build timed out: ${build.logTail.trim() || build.message}`,
			);
		}
		if (build.status !== "complete") {
			throw new Error(
				`Build failed${
					build.exitCode !== null ? ` (exit ${build.exitCode})` : ""
				}: ${build.logTail.trim() || build.launchLog.trim() || build.message}`,
			);
		}
		if (build.successMarkerDetected) {
			await record("build-and-snapshot", "running", build.message);
		}
		await record("build-and-snapshot", "running", "Astro build completed");
		return {
			workspace: attemptWorkspace,
			stagingAttemptId: attempt.stagingAttemptId,
			sourceDigest: editableSource.digest,
			release: await identifyThemeRelease(
				sandbox,
				templateSlug,
				attemptWorkspace,
			),
		};
	} catch (error) {
		if (error instanceof CmsUnknownProcessOutcomeError) throw error;
		await removeDeployAttemptWorkspace(sandbox, attemptWorkspace).catch(
			() => undefined,
		);
		throw error;
	}
}
