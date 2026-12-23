import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** Cache file for this exact scanner and denylist, or null outside a git checkout. */
export function demoIdentityCacheFile(root: string): string | null {
	try {
		const common = execFileSync("git", ["rev-parse", "--git-common-dir"], {
			cwd: root,
			encoding: "utf8",
		}).trim();
		const key = new Bun.CryptoHasher("sha256")
			.update(
				readFileSync(new URL("./lint-demo-identities.ts", import.meta.url)),
			)
			.update(
				readFileSync(new URL("./demo-identity-hashes.json", import.meta.url)),
			)
			.update(readFileSync(new URL(import.meta.url)))
			.digest("hex")
			.slice(0, 16);
		return join(
			isAbsolute(common) ? common : join(root, common),
			"lint-cache",
			`demo-identities-${key}.txt`,
		);
	} catch {
		return null;
	}
}

export function readCache(file: string | null): Set<string> {
	if (!file) return new Set();
	try {
		return new Set(
			readFileSync(file, "utf8")
				.split("\n")
				.filter((line) => /^[a-f0-9]{64}$/.test(line)),
		);
	} catch {
		return new Set();
	}
}

export function writeCache(file: string | null, clean: Set<string>) {
	if (!file) return;
	try {
		mkdirSync(join(file, ".."), { recursive: true });
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, [...clean].join("\n") + "\n");
		renameSync(tmp, file);
	} catch {
		// The cache only saves time; a read-only common dir scans in full.
	}
}
