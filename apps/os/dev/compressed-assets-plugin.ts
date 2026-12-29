import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants } from "node:zlib";
import type { Plugin } from "vite";

const compress = promisify(brotliCompress);

/**
 * Writes a `.br` file beside each script and style. The build has time for the
 * strongest compression, which the network edge does not: the files are about
 * 15% smaller on their way to the browser. `os-worker-assets.ts` sends them.
 */
export function compressedAssetsPlugin(): Plugin {
	return {
		name: "tedix-compressed-assets",
		apply: "build",
		applyToEnvironment: (environment) => environment.name === "client",
		async writeBundle({ dir }, bundle) {
			if (!dir) return;
			await Promise.all(
				Object.keys(bundle)
					.filter((name) => /^assets\/.+\.(?:js|css)$/.test(name))
					.map(async (name) => {
						const file = path.join(dir, name);
						const source = await readFile(file);
						await writeFile(
							`${file}.br`,
							await compress(source, {
								params: {
									[constants.BROTLI_PARAM_QUALITY]: 11,
									[constants.BROTLI_PARAM_SIZE_HINT]: source.length,
								},
							}),
						);
					}),
			);
		},
	};
}
