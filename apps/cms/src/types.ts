import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import type {
	CmsGenerationInput,
	CmsGenerationResult,
} from "@tedix/api-contract/schemas/cms-generation";
import type { SiteBuilderSandboxRuntime } from "./container/site-builder-sandbox";
import type { CmsDeployWorkflowParams } from "./agent/deploy-admission";
import type { ImageGenerationWorkflowParams } from "./agent/image-generation-types";
import type { CmsPlatformHostEnv } from "./platform-hosts";

// Cloudflare's generated binding types are the provider contract.
export type ArtifactsBinding = Pick<Artifacts, "get" | "create">;

export interface AppBindings extends CmsPlatformHostEnv, CoreStoreEnv {
	API_SERVICE: Fetcher & {
		generateCmsModel(input: CmsGenerationInput): Promise<CmsGenerationResult>;
	};
	SITE_BUILDER_SANDBOX: DurableObjectNamespace<SiteBuilderSandboxRuntime>;
	SITE_BUILDER_STORAGE: R2Bucket;
	BUNDLES_BUCKET: R2Bucket;
	ARTIFACTS?: ArtifactsBinding;
	DEPLOY_WORKFLOW: Workflow<CmsDeployWorkflowParams>;
	IMAGE_GENERATION_WORKFLOW: Workflow<ImageGenerationWorkflowParams>;
	ENVIRONMENT: string;
	GIT_SHA: string;
	DESCOPE_PROJECT_ID: string;
	DESCOPE_BASE_URL: string;
	DESCOPE_MANAGEMENT_KEY: string;
	CF_ACCOUNT_ID: string;
	PLATFORM_SERVICE_TOKEN?: string;
	CMS_INTERNAL_AUTH_TOKEN?: string;
	/**
	 * JSON map of org-slug → Emdash PAT (ec_pat_...) for service-to-service CMS calls.
	 * Used when the forwarded auth is an API key rather than a Descope user JWT.
	 * Example: {"tedix":"ec_pat_xxx","acme":"ec_pat_yyy"}
	 */
	CMS_SERVICE_KEYS?: string;
	CMS_DISPATCH?: Fetcher;
}

export type AppEnv = { Bindings: AppBindings };
