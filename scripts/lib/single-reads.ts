import { READ_BATCH_PATH } from "@tedix/api-contract/utils/read-batch";
import type { BrowserContext, Route } from "playwright";

/** Whether Tedix OS sent this request for several reads at once. */
export const isReadBatch = (url: URL) =>
	url.pathname === `/api${READ_BATCH_PATH}`;

/** Tedix OS then sends every read on its own, to its own address. */
export const refuseReadBatch = (route: Route) => route.fulfill({ status: 404 });

/** Let a check see and limit each read of a page by its own address. */
export async function readOneByOne(context: BrowserContext) {
	await context.route(isReadBatch, refuseReadBatch);
	return context;
}
