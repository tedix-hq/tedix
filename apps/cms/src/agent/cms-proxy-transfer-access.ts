import { buildCmsAuthHeaderCandidates } from "./cms-proxy-auth";
import type { CmsProxyContext } from "./cms-proxy-runtime";
import { getCmsTemplateSelection } from "./storage";

const slugPattern = /^[a-z][a-z0-9-]{0,62}$/;
export const operationPattern = /^[A-Za-z0-9_-]{1,64}$/;

export type TransferArgs = {
	sourceSlug: string;
	targetSlug: string;
	exportOperationId: string;
	importOperationId?: string;
	limit?: number;
	cursor?: string;
};

type TransferAccess = {
	source: CmsProxyContext;
	target: CmsProxyContext;
};

function requireOperationId(value: string): void {
	if (!operationPattern.test(value)) throw new Error("Invalid operation ID");
}

export async function authorizeSiteTransfer(
	ctx: CmsProxyContext,
	args: TransferArgs,
): Promise<TransferAccess> {
	if (!ctx.isPlatformAdmin)
		throw new Error(
			"Platform admin required for site transfer. The calling credential must carry platform:admin or a platform-admin role; ordinary MCP admin scopes do not qualify. Eligible humans can use tedix login --scope-profile platform-admin and explicitly approve Platform administration. Tedis require an existing platform_admin capability profile through trusted delegation.",
		);
	if (!ctx.db || !ctx.cmsDispatch) {
		throw new Error(
			"Transfer bridge requires platform storage and CMS_DISPATCH",
		);
	}
	if (
		!slugPattern.test(args.sourceSlug) ||
		!slugPattern.test(args.targetSlug) ||
		args.sourceSlug === args.targetSlug
	) {
		throw new Error("Distinct valid source and target slugs required");
	}
	requireOperationId(args.exportOperationId);
	if (args.importOperationId) requireOperationId(args.importOperationId);
	const [source, target] = await Promise.all([
		getCmsTemplateSelection(ctx.db, args.sourceSlug),
		getCmsTemplateSelection(ctx.db, args.targetSlug),
	]);
	if (!source || !target || source.organizationId !== target.organizationId) {
		throw new Error(
			"Source and target must be active sites owned by the same organization",
		);
	}
	if (ctx.humanAuthRequired) {
		if (
			!ctx.humanIdentity ||
			!ctx.internalAuthToken ||
			!ctx.loadTransferHumanIdentity
		)
			throw new Error("Verified human transfer identities required");
		const [sourceIdentity, targetIdentity] = await Promise.all([
			ctx.loadTransferHumanIdentity(args.sourceSlug),
			ctx.loadTransferHumanIdentity(args.targetSlug),
		]);
		if (
			!sourceIdentity ||
			!targetIdentity ||
			sourceIdentity.slug !== args.sourceSlug ||
			targetIdentity.slug !== args.targetSlug ||
			sourceIdentity.subject !== ctx.humanIdentity.subject ||
			targetIdentity.subject !== ctx.humanIdentity.subject
		)
			throw new Error("Verified human transfer identities required");
		return {
			source: {
				...ctx,
				orgSlug: args.sourceSlug,
				humanIdentity: sourceIdentity,
				serviceApiKey: undefined,
			},
			target: {
				...ctx,
				orgSlug: args.targetSlug,
				humanIdentity: targetIdentity,
				serviceApiKey: undefined,
			},
		};
	}
	if (!ctx.loadTransferServiceKey)
		throw new Error("Source and target Emdash service PATs required");
	const [sourceKey, targetKey] = await Promise.all([
		ctx.loadTransferServiceKey(args.sourceSlug),
		ctx.loadTransferServiceKey(args.targetSlug),
	]);
	if (!sourceKey?.startsWith("ec_pat_") || !targetKey?.startsWith("ec_pat_")) {
		throw new Error("Source and target Emdash service PATs required");
	}
	return {
		source: { ...ctx, orgSlug: args.sourceSlug, serviceApiKey: sourceKey },
		target: { ...ctx, orgSlug: args.targetSlug, serviceApiKey: targetKey },
	};
}

export function transferAuthHeaders(
	ctx: CmsProxyContext,
): Record<string, string> {
	if (ctx.humanAuthRequired) {
		const candidate = buildCmsAuthHeaderCandidates(ctx)[0];
		if (!candidate)
			throw new Error("Verified human transfer identities required");
		return candidate.headers;
	}
	return { Authorization: `Bearer ${ctx.serviceApiKey}` };
}
