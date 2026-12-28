/**
 * Build the production Worker as separate modules; `split-worker-build.ts`
 * says why. As one 12 MB script, a new isolate parsed all of it before it could
 * receive a message.
 *
 * - `start`: what the entrypoint needs when an isolate starts, including every
 *   object class, which still runs only when an object is constructed.
 * - `app`: everything else, split by which entry points need it.
 */
import { join } from "node:path";
import {
	buildSplitWorker,
	writeSplitDeployConfig,
} from "../../../scripts/split-worker-build";

const appRoot = join(import.meta.dirname, "..");

const chunks = await buildSplitWorker({
	appRoot,
	entry: join(appRoot, "src/index.ts"),
	outdir: join(appRoot, "dist/worker"),
	groups: [
		{ name: "start", tags: ["$initial"], priority: 1 },
		{ name: "app", minShareCount: 2, entriesAware: true, priority: 0 },
	],
});
writeSplitDeployConfig(appRoot, chunks);
