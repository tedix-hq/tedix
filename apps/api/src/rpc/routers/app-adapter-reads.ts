import { getAdaptersByAppId } from "@tedix/db/queries/adapters";
import { requireAppForOrg } from "../app-scope";
import { withOrg } from "../org-scope";
import { readAppAdaptersOs } from "./app-adapter-procedures";
import {
	requireAdapterForApp,
	toAdapterDetails,
	toAdapterSummary,
} from "./app-adapter-record";

export const listAppAdapters = readAppAdaptersOs.list
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appId, limit, offset } = input;

		const orgId = context.organizationId;
		await requireAppForOrg(db, orgId, appId);

		const allAdapters = await getAdaptersByAppId(db, appId);
		const total = allAdapters.length;
		const pagedAdapters = allAdapters.slice(offset, offset + limit);

		return {
			data: pagedAdapters.map(toAdapterSummary),
			pagination: {
				limit,
				offset,
				total,
				hasMore: offset + limit < total,
			},
		};
	});

export const getAppAdapter = readAppAdaptersOs.get
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appId, adapterId } = input;

		const orgId = context.organizationId;
		await requireAppForOrg(db, orgId, appId);

		const adapter = await requireAdapterForApp(db, appId, adapterId);
		return toAdapterDetails(adapter);
	});
