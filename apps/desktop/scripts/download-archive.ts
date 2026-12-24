import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export async function downloadArchive(
	url: string,
	digest: string | undefined,
	cacheDirectory: string,
): Promise<Buffer> {
	if (!digest || !/^sha256:[a-f0-9]{64}$/.test(digest))
		throw new Error("The download needs a SHA-256 digest.");
	const matches = (bytes: Buffer) =>
		`sha256:${createHash("sha256").update(bytes).digest("hex")}` === digest;
	const cached = join(cacheDirectory, `${digest.slice(7)}.zip`);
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
