import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** Kept between builds, so a release needs each pinned download once. */
export const archiveCache = join(homedir(), ".cache", "tedix", "bun-archives");

export async function downloadArchive(
	url: string,
	digest: string | undefined,
	cacheDirectory: string,
): Promise<Buffer> {
	const [, kind, hex] =
		/^(sha256|sha512):([a-f0-9]{64}|[a-f0-9]{128})$/.exec(digest ?? "") ?? [];
	if (!kind || hex?.length !== (kind === "sha256" ? 64 : 128))
		throw new Error("The download needs a SHA-256 or SHA-512 digest.");
	const matches = (bytes: Buffer) =>
		createHash(kind).update(bytes).digest("hex") === hex;
	const cached = join(cacheDirectory, `${hex}.zip`);
	try {
		const bytes = await readFile(cached);
		if (matches(bytes)) return bytes;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}

	await mkdir(cacheDirectory, { recursive: true });
	const temporary = await mkdtemp(join(cacheDirectory, ".download-"));
	try {
		const archive = join(temporary, "archive.zip");
		// curl works on the Mac runners where Bun's archive fetch has failed.
		await exec("/usr/bin/curl", [
			"--fail",
			"--location",
			"--silent",
			"--show-error",
			"--connect-timeout",
			"20",
			"--max-time",
			"180",
			"--output",
			archive,
			url,
		]);
		const bytes = await readFile(archive);
		if (!matches(bytes)) throw new Error("The download failed its checksum.");
		// Publish only complete, verified archives; jobs extract their own executables.
		await rename(archive, cached);
		return bytes;
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}
}
