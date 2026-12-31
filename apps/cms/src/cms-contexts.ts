import { coreQueryDb } from "@tedix/db/core-store/scope";
import {
	requiresCmsHumanAuth,
	resolveCmsHumanAuthorization,
	type CmsHumanAuthResolution,
} from "./agent/cms-human-auth";
import type { CmsProxyContext } from "./agent/cms-proxy-runtime";
import { type DeployContext, listVersions, rollback } from "./agent/deploy";
import { startCmsDeployWorkflow } from "./agent/deploy-admission";
import { getActiveCmsSiteForPermit } from "./agent/cms-restore-permit";
import { activeVersionFailedHealthCheck } from "./agent/deploy-status";
import {
	getCmsBundleDeployGeneration,
	getCmsTemplateSelection,
	getCmsHumanSiteAuthority,
} from "./agent/storage";
import {
	THEME_ARTIFACTS_NAMESPACE,
	isArtifactsNotFound,
	themeArtifactRepoName,
	themeArtifactRemote,
} from "./agent/theme-artifact-repo";
import type { SiteBuilderToolContext } from "./agent/tools-shared";
import type { AuthenticatedRequest } from "./cms-auth";
import {
	buildDeployConfig,
	getPreviewHostname,
	mapImageGenerationStatus,
	mapWorkflowStatus,
	parseCmsServiceKeys,
} from "./cms-deploy-status";
import { getSiteBuilderSandbox } from "./sandbox";
import { loadServiceKey } from "./service-key-storage";
import { normalizeCmsTemplateSlug } from "./template-policy";
import type { AppEnv } from "./types";

/** A site whose first version never became healthy still opens from its starter. */
async function onlyFailedFirstVersion(env: AppEnv["Bindings"], slug: string) {
	const db = coreQueryDb(env);
	const { activeVersion } = await getCmsBundleDeployGeneration(db, slug);
	return (
		activeVersion !== null &&
		activeVersionFailedHealthCheck(
			env.SITE_BUILDER_STORAGE,
			await getActiveCmsSiteForPermit(db, slug),
			activeVersion,
		)
	);
}

export async function buildSiteBuilderContext(
	orgSlug: string,
	env: AppEnv["Bindings"],
	auth: AuthenticatedRequest,
	humanAuth: CmsHumanAuthResolution,
	recordMcpAuditEvent?: SiteBuilderToolContext["recordMcpAuditEvent"],
	options?: {
		knownSelection?: Awaited<ReturnType<typeof getCmsTemplateSelection>>;
		skipServiceKey?: boolean;
	},
): Promise<SiteBuilderToolContext> {
	// Discovery must not start SDK configuration that outlives its request.
	let sandbox: ReturnType<typeof getSiteBuilderSandbox> | undefined;
	const getRequestSandbox = () =>
		(sandbox ??= getSiteBuilderSandbox(env, orgSlug));
	const deployCtx: DeployContext = {
		config: buildDeployConfig(env),
		get sandbox() {
			return getRequestSandbox();
		},
		bundlesBucket: env.BUNDLES_BUCKET,
		platformDb: coreQueryDb(env),
	};

	const assertOrgOperationAllowed = (targetOrgSlug: string, action: string) => {
		if (targetOrgSlug !== orgSlug && !auth.platformAdmin) {
			throw new Error(
				`Platform admin authority required to ${action} org "${targetOrgSlug}" from "${orgSlug}"`,
			);
		}
	};

	const humanAuthRequired = requiresCmsHumanAuth(auth.forwardedAuth, auth.user);
	const [serviceApiKey, templateSelection] = await Promise.all([
		options?.skipServiceKey || !env.SITE_BUILDER_STORAGE
			? Promise.resolve(undefined)
			: loadServiceKey(
					env.SITE_BUILDER_STORAGE,
					orgSlug,
					parseCmsServiceKeys(env.CMS_SERVICE_KEYS),
				),
		options?.knownSelection !== undefined
			? Promise.resolve(options.knownSelection)
			: getCmsTemplateSelection(coreQueryDb(env), orgSlug),
	]);
	const templateSlug = normalizeCmsTemplateSlug(
		templateSelection?.blogTemplateSlug ?? templateSelection?.metaTemplateSlug,
	);

	return {
		orgSlug,
		recordMcpAuditEvent,
		templateSlug,
		get sandbox() {
			return getRequestSandbox();
		},
		artifactCommitSandbox: (jobId) =>
			getSiteBuilderSandbox(env, orgSlug, { kind: "artifact-commit", jobId }),
		prepareAuthoringWorkspace: async () => {
			const sandbox = getRequestSandbox();
			const state = await sandbox.getAuthoringWorkspaceState();
			if (state === "modified") return;
			if (state === "ready") {
				await sandbox.prepareAuthoringWorkspace({
					templateSlug,
					existingSite: true,
				});
				return;
			}
			const authority = await getCmsHumanSiteAuthority(
				coreQueryDb(env),
				orgSlug,
			);
			let source: { remote: string; token: string } | undefined;
			if (env.ARTIFACTS) {
				let repo;
				try {
					repo = await env.ARTIFACTS.get(themeArtifactRepoName(orgSlug));
				} catch (error) {
					if (!isArtifactsNotFound(error)) throw error;
				}
				if (repo)
					source = {
						remote: themeArtifactRemote(env.CF_ACCOUNT_ID, orgSlug),
						token: await (await repo.createToken("read", 600)).plaintext,
					};
			}
			await sandbox.prepareAuthoringWorkspace({
				templateSlug,
				existingSite:
					Boolean(authority?.activeBundleEtag) &&
					!(await onlyFailedFirstVersion(env, orgSlug)),
				source,
			});
		},
		previewHostname: `${getPreviewHostname(env)}/preview/${orgSlug}`,
		storage: env.SITE_BUILDER_STORAGE,
		bundlesBucket: env.BUNDLES_BUCKET,
		artifacts: env.ARTIFACTS,
		artifactsAccountId: env.CF_ACCOUNT_ID,
		artifactsNamespace: THEME_ARTIFACTS_NAMESPACE,
		gitSha: env.GIT_SHA,
		environment: env.ENVIRONMENT || "production",
		forwardedAuth: undefined,
		humanAuthRequired,
		humanIdentity: humanAuth.identity,
		humanAuthDenial: humanAuth.denial,
		serviceApiKey,
		loadTransferHumanIdentity: async (slug) =>
			auth.user && humanAuthRequired
				? (
						await resolveCmsHumanAuthorization({
							db: coreQueryDb(env),
							descope: env,
							slug,
							user: auth.user,
						})
					).identity
				: null,
		loadTransferServiceKey: (slug) =>
			loadServiceKey(
				env.SITE_BUILDER_STORAGE,
				slug,
				parseCmsServiceKeys(env.CMS_SERVICE_KEYS),
			),
		internalAuthToken: env.CMS_INTERNAL_AUTH_TOKEN,
		isPlatformAdmin: auth.platformAdmin,
		mediaMaintenanceAuthorized: auth.platformAdmin || auth.cmsMaintenance,
		cmsDispatch: env.CMS_DISPATCH,
		generateModel: (input) => env.API_SERVICE.generateCmsModel(input),
		db: coreQueryDb(env),
		getSandboxForOrg: (slug: string) => {
			assertOrgOperationAllowed(slug, "open sandbox for");
			return getSiteBuilderSandbox(env, slug);
		},
		startDeploy: async (slug, summary, sourceCommit, options) => {
			assertOrgOperationAllowed(slug, "deploy");
			const admission = await startCmsDeployWorkflow({
				workflow: env.DEPLOY_WORKFLOW,
				db: coreQueryDb(env),
				orgSlug: slug,
				summary,
				sourceCommit,
				...options,
				bundlesBucket: env.BUNDLES_BUCKET,
			});
			return { jobId: admission.jobId };
		},
		getDeployStatus: (jobId) => mapWorkflowStatus(env, jobId, orgSlug),
		startImageGeneration: async (params) => {
			assertOrgOperationAllowed(params.orgSlug, "generate image for");
			const instance = await env.IMAGE_GENERATION_WORKFLOW.create({
				params,
			});
			return { jobId: instance.id };
		},
		getImageGenerationStatus: (jobId) =>
			mapImageGenerationStatus(
				env,
				jobId,
				(snapshotOrg) => snapshotOrg === orgSlug,
			),
		rollback: (slug, version) => {
			assertOrgOperationAllowed(slug, "rollback");
			return rollback(deployCtx, slug, version);
		},
		listVersions: (slug) => {
			assertOrgOperationAllowed(slug, "list versions for");
			return listVersions(env.BUNDLES_BUCKET, coreQueryDb(env), slug);
		},
	};
}

export async function buildCmsProxyContext(
	orgSlug: string,
	env: AppEnv["Bindings"],
	auth: AuthenticatedRequest,
	humanAuth: CmsHumanAuthResolution,
): Promise<CmsProxyContext> {
	const humanAuthRequired = requiresCmsHumanAuth(auth.forwardedAuth, auth.user);
	const serviceApiKey = await loadServiceKey(
		env.SITE_BUILDER_STORAGE,
		orgSlug,
		parseCmsServiceKeys(env.CMS_SERVICE_KEYS),
	);

	return {
		orgSlug,
		mediaMaintenanceAuthorized: auth.platformAdmin || auth.cmsMaintenance,
		forwardedAuth: undefined,
		humanAuthRequired,
		humanIdentity: humanAuth.identity,
		humanAuthDenial: humanAuth.denial,
		serviceApiKey,
		isPlatformAdmin: auth.platformAdmin,
		loadTransferHumanIdentity: async (slug) =>
			auth.user && humanAuthRequired
				? (
						await resolveCmsHumanAuthorization({
							db: coreQueryDb(env),
							descope: env,
							slug,
							user: auth.user,
						})
					).identity
				: null,
		loadTransferServiceKey: (slug) =>
			loadServiceKey(
				env.SITE_BUILDER_STORAGE,
				slug,
				parseCmsServiceKeys(env.CMS_SERVICE_KEYS),
			),
		internalAuthToken: env.CMS_INTERNAL_AUTH_TOKEN,
		environment: env.ENVIRONMENT || "production",
		cmsDispatch: env.CMS_DISPATCH,
		db: coreQueryDb(env),
		bundlesBucket: env.BUNDLES_BUCKET,
	};
}
