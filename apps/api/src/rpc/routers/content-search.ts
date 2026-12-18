import type { DbClient } from "@tedix/db/client";
import { listContentSourceDocumentsByObjectKeys } from "@tedix/db/queries/content-sources";
import {
	type AiSearchEnv,
	searchContent,
} from "../../integrations/ai-search/content-search";

export function searchIndexedContent(
	env: CloudflareEnv,
	query: string,
	options: {
		db: DbClient;
		appId: string;
		organizationId: string;
		limit?: number;
	},
) {
	return searchContent(env as unknown as AiSearchEnv, query, {
		...options,
		resolveDocuments: async (appId, objectKeys) => {
			const documents = await listContentSourceDocumentsByObjectKeys(
				options.db,
				appId,
				objectKeys,
			);
			return new Map(
				documents.map((document) => [document.objectKey, document]),
			);
		},
	});
}
