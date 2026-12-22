import { RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import type {
	CmsAiSearchAdmission,
	CmsAiSearchAdmissionInput,
	RecordCmsAiSearchUsageInput,
} from "@tedix/api-contract/schemas/retrieval-admission";
import { withSharedCmsRestorePermit } from "./tenant-restore-fence";
import { CmsRestoreFenceUnavailableError } from "./tenant-restore-permit-queries";
import {
	assertTenantAiSearchLogicalName,
	tenantAiSearchCreateConfig,
	tenantAiSearchUpdateConfig,
} from "./tenant-ai-search-policy";

type AiSearchItems = {
	upload(
		name: string,
		content: string,
		options?: { metadata?: Record<string, unknown> },
	): Promise<unknown>;
	delete(itemId: string): Promise<void>;
};
type AiSearchInstance = {
	info(): Promise<unknown>;
	update(config: Record<string, unknown>): Promise<unknown>;
	search(params: Record<string, unknown>): Promise<unknown>;
	items: AiSearchItems;
};
export interface TenantAiSearchNamespace {
	get(instanceId: string): AiSearchInstance;
	create(config: Record<string, unknown>): Promise<AiSearchInstance>;
}

/** The API's admission for tenant model calls (its InternalEntrypoint). */
export interface CmsAiSearchAdmissionService {
	admitCmsAiSearch(
		input: CmsAiSearchAdmissionInput,
	): Promise<CmsAiSearchAdmission>;
	recordCmsAiSearchUsage(input: RecordCmsAiSearchUsageInput): Promise<void>;
}

interface TenantAiSearchEnv {
	AI_SEARCH: TenantAiSearchNamespace;
	DB_DO: DurableObjectNamespace;
	API_SERVICE?: CmsAiSearchAdmissionService;
}

interface TenantAiSearchProps {
	instanceId: string;
	siteId: string;
	slug: string;
	restoreEpoch: number;
}

async function withAiSearchPermit<T>(
	env: TenantAiSearchEnv,
	identity: TenantAiSearchProps,
	run: () => Promise<T>,
): Promise<T> {
	return withSharedCmsRestorePermit(env, identity, run);
}

/**
 * Uploads and queries send tenant content to AI Search's embedding model on
 * Tedix's account. The API admits each one for the site's organization first
 * (residency, caps, payer); a refusal throws before anything is sent, and the
 * usage is recorded on that organization afterwards.
 */
async function withModelAdmission<T>(
	env: TenantAiSearchEnv,
	identity: TenantAiSearchProps,
	operation: CmsAiSearchAdmissionInput["operation"],
	inputCharacters: number,
	run: () => Promise<T>,
): Promise<T> {
	const api = env.API_SERVICE;
	if (!api)
		throw new Error(
			"AI Search needs the API service to admit this model call. No model request was sent.",
		);
	const admission = await api.admitCmsAiSearch({
		siteId: identity.siteId,
		operation,
		inputCharacters,
	});
	let sent = false;
	const startedAt = Date.now();
	try {
		const result = await run();
		sent = true;
		return result;
	} catch (error) {
		// A restore-fence refusal raises before the provider is reached.
		sent = !(error instanceof CmsRestoreFenceUnavailableError);
		throw error;
	} finally {
		await api
			.recordCmsAiSearchUsage({
				admission,
				sent,
				inputCharacters,
				callDurationMs: Date.now() - startedAt,
			})
			.catch((error: unknown) => {
				console.error("[cms-runtime] AI Search usage record failed", {
					error: error instanceof Error ? error.name : "unknown",
				});
			});
	}
}

function queryCharacters(params: Record<string, unknown>): number {
	const query = params.query ?? params.messages;
	return typeof query === "string"
		? query.length
		: JSON.stringify(query ?? "").length;
}

class TenantAiSearchItems extends RpcTarget {
	constructor(
		private readonly items: AiSearchItems,
		private readonly env: TenantAiSearchEnv,
		private readonly identity: TenantAiSearchProps,
	) {
		super();
	}
	upload(
		name: string,
		content: string,
		options?: { metadata?: Record<string, unknown> },
	) {
		return withModelAdmission(
			this.env,
			this.identity,
			"index",
			content.length,
			() =>
				withAiSearchPermit(this.env, this.identity, () =>
					this.items.upload(name, content, options),
				),
		);
	}
	delete(itemId: string) {
		return withAiSearchPermit(this.env, this.identity, () =>
			this.items.delete(itemId),
		);
	}
}

class TenantAiSearchInstance extends RpcTarget {
	private readonly itemOperations: TenantAiSearchItems;
	constructor(
		private readonly instance: AiSearchInstance,
		private readonly env: TenantAiSearchEnv,
		private readonly identity: TenantAiSearchProps,
	) {
		super();
		this.itemOperations = new TenantAiSearchItems(
			instance.items,
			env,
			identity,
		);
	}
	get items() {
		// RpcTarget hides instance properties across the RPC boundary. A prototype
		// getter is required so the tenant can pipeline `instance.items.upload()`
		// through this capability without exposing the native namespace itself.
		return this.itemOperations;
	}
	info() {
		return this.instance.info();
	}
	update(config: Record<string, unknown>) {
		const validated = tenantAiSearchUpdateConfig(config);
		return withAiSearchPermit(this.env, this.identity, () =>
			this.instance.update(validated),
		);
	}
	search(params: Record<string, unknown>) {
		return withModelAdmission(
			this.env,
			this.identity,
			"query",
			queryCharacters(params),
			() => this.instance.search(params),
		);
	}
}

export class TenantAiSearch extends WorkerEntrypoint<
	TenantAiSearchEnv,
	TenantAiSearchProps
> {
	get(logicalName: string) {
		assertTenantAiSearchLogicalName(logicalName);
		return new TenantAiSearchInstance(
			this.env.AI_SEARCH.get(this.ctx.props.instanceId),
			this.env,
			this.ctx.props,
		);
	}
	async create(config: Record<string, unknown>) {
		const validated = tenantAiSearchCreateConfig(
			config,
			this.ctx.props.instanceId,
		);
		return new TenantAiSearchInstance(
			await withAiSearchPermit(this.env, this.ctx.props, () =>
				this.env.AI_SEARCH.create(validated),
			),
			this.env,
			this.ctx.props,
		);
	}
}
