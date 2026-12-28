import type { ContentFreeException } from "@tedix/worker-kit/content-free-exception";
import { createLogger } from "@tedix/worker-kit/logger";

type DocsLogFields = {
	siteId: string;
	failure: ContentFreeException;
};

export const docsLogger = createLogger<DocsLogFields>({
	component: "docs-runtime",
});
