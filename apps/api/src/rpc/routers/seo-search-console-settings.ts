import { updateApp } from "@tedix/db/queries/app-records";
import type { AppMetadata } from "@tedix/db/schema/apps";
import { requireAppForOrg } from "../app-scope";
import { type OrgContext, withOrg } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { createError, ErrorCodes } from "../orpc";
import { getAppMetadata } from "./seo-app-metadata";
import { authedOs } from "./seo-procedure-builder";

export const configure = authedOs.configure
	.use(AUTHZ.appsWrite)
	.use(withOrg)
	.handler(
		async ({
			input,
			context,
		}: {
			input: {
				appId: string;
				googleVerification?: string | null;
				indexNowKey?: string | null;
				gscPropertyUrl?: string | null;
			};
			context: OrgContext;
		}) => {
			const orgId = context.organizationId;
			const app = await requireAppForOrg(context.db, orgId, input.appId);
			const existing = getAppMetadata(app);
			const prevSeo = existing.seoConfig ?? {};

			const next = {
				...prevSeo,
				googleVerification:
					input.googleVerification === undefined
						? prevSeo.googleVerification
						: (input.googleVerification ?? undefined),
				indexNowKey:
					input.indexNowKey === undefined
						? prevSeo.indexNowKey
						: (input.indexNowKey ?? undefined),
				gscPropertyUrl:
					input.gscPropertyUrl === undefined
						? prevSeo.gscPropertyUrl
						: (input.gscPropertyUrl ?? undefined),
			};

			const updatedMetadata: AppMetadata = {
				...existing,
				seoConfig: next,
			};

			const updated = await updateApp(context.db, input.appId, {
				metadata: updatedMetadata,
			});
			if (!updated) {
				throw createError(
					ErrorCodes.INTERNAL_SERVER_ERROR,
					"Failed to update app seoConfig",
				);
			}

			return {
				success: true as const,
				seoConfig: {
					googleVerification: next.googleVerification ?? null,
					indexNowKey: next.indexNowKey ?? null,
					gscPropertyUrl: next.gscPropertyUrl ?? null,
				},
			};
		},
	);
