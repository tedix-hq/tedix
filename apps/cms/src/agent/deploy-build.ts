import { coreQueryDb } from "@tedix/db/core-store/scope";
import { NonRetryableError } from "cloudflare:workflows";
import type { CmsSandbox } from "../sandbox";
import type { AppBindings } from "../types";
import {
	resolveCmsPrivacyBannerEnabled,
	runCmsSandboxBuildToCompletion,
} from "./build-runner";
import { CmsUnknownProcessOutcomeError } from "./cms-restore-permit";
import {
	clearDeployAttemptBuildOutput,
	removeDeployAttemptWorkspace,
} from "./deploy-attempt-workspace";
import { processFailureMessage, shellQuote } from "./deploy-build-process";
import type { createSourceWorkspace } from "./deploy-source-workspace";
import { patchLocaleConfig } from "./deploy-locale-config";
import type { RecordDeployPhase } from "./deploy-status";
import {
	restoreNodeModulesBackup,
	saveNodeModulesBackup,
} from "./node-modules-backup";
import {
	type EditableThemeSource,
	requirePinnedEditableThemeSource,
} from "./source-provenance";
import { getCmsPublicBuildRoute } from "./storage";
import { platformThemeLock, platformThemeManifest } from "./theme-dependencies";
import { identifyThemeRelease } from "./theme-release";

export const CMS_BUILD_PREPARATION_BUDGET_MS = 5 * 60 * 1000;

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
			coreQueryDb(env),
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
			coreQueryDb(env),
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
		const publicBuildRoute = await getCmsPublicBuildRoute(
			coreQueryDb(env),
			orgSlug,
		);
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
