import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fetchReleaseAsset, type FoundUpdate } from "./update-feed";
import { withProblem } from "./update-problem";

const DOWNLOAD_IDLE_MS = 60_000;

export async function checksum(
	file: string,
	signal: AbortSignal,
): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(file, { signal }))
		hash.update(chunk);
	return hash.digest("hex");
}

/** Only a complete, verified download gets its final name. */
export async function downloadReleaseAsset(
	asset: FoundUpdate,
	file: string,
	stop: AbortSignal,
	progress: (received: number, total: number) => void,
): Promise<void> {
	const { size, sha256 } = asset;
	const partial = `${file}.part`;
	const stalled = new AbortController();
	const signal = AbortSignal.any([stop, stalled.signal]);
	// A forced quit may have left an incomplete file.
	await rm(partial, { force: true });
	const download = await fetchReleaseAsset(asset, signal);
	const total = size || Number(download.headers.get("content-length")) || 0;
	let received = 0;
	let shown = 0;
	const idle = setTimeout(() => {
		stalled.abort(new Error("No download data arrived for one minute."));
	}, DOWNLOAD_IDLE_MS).unref();
	try {
		try {
			await pipeline(
				Readable.fromWeb(download.body as never),
				async function* (chunks: AsyncIterable<Buffer>) {
					for await (const chunk of chunks) {
						if (chunk.length > 0) idle.refresh();
						received += chunk.length;
						if (size > 0 && received > size)
							throw withProblem(
								new Error("The download exceeds its release manifest size"),
								{ kind: "damaged" },
							);
						// About ten times a second is enough for a progress bar.
						if (Date.now() - shown > 100) {
							shown = Date.now();
							progress(received, total);
						}
						yield chunk;
					}
				},
				createWriteStream(partial, { flags: "wx", mode: 0o600 }),
				{ signal },
			);
		} finally {
			clearTimeout(idle);
		}
		if (size > 0 && received !== size)
			throw withProblem(
				new Error("The download is smaller than its release manifest size"),
				{ kind: "damaged" },
			);
		progress(received, total);
		if ((await checksum(partial, signal)) !== sha256)
			throw withProblem(new Error("The download did not match its checksum"), {
				kind: "damaged",
			});
		await rename(partial, file);
	} catch (error) {
		await rm(partial, { force: true });
		throw signal.reason ?? error;
	}
}
