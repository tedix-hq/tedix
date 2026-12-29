import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
} from "node:fs";
import { join } from "node:path";

/**
 * The program that keeps live terminals, from the published `pi-env` package.
 * That package holds one for every system (51 MB) and depends on much more,
 * so a build takes only the one file it ships, by its pinned checksum.
 * Its license is in LICENSES/third-party/earendil-pi-MIT.txt.
 */
const VERSION = "1.12.0";
const PACKAGE = {
	url: `https://registry.npmjs.org/@earendil-works/pi-env/-/pi-env-${VERSION}.tgz`,
	sha512:
		"g1i+gRxSFqPMsupkKV0UPrKIAI86Ot1TB5340Kc6RBfwCtZmFOcfybwbnsd+i8c3paByTs/ySMSdc3LxO7IT6w==",
};
const PROGRAMS: Record<string, string> = {
	arm64: "4f3b2839f9543c6b2c323bf583739a719c719f3e859d80250351fa2ebfeea0f8",
	x64: "1007795f89e8b4916ad3b64000891fc8e08dd57830ba1765a08203f0efe38867",
};

const digest = (algorithm: string, encoding: "hex" | "base64", path: string) =>
	createHash(algorithm).update(readFileSync(path)).digest(encoding);

/** The path of the macOS program for this processor, downloaded once. */
export async function terminalDaemon(
	root: string,
	arch: string,
): Promise<string> {
	const sha256 = PROGRAMS[arch];
	if (!sha256) throw new Error(`No terminal program for macOS on ${arch}`);
	const cache = join(root, "dist", "terminal-daemon");
	const program = join(cache, `pi-env-${VERSION}-${arch}.daemon`);
	if (existsSync(program) && digest("sha256", "hex", program) === sha256)
		return program;
	mkdirSync(cache, { recursive: true });
	const temporary = mkdtempSync(join(cache, ".download-"));
	try {
		const archive = join(temporary, "package.tgz");
		execFileSync("curl", [
			"--fail",
			"--location",
			"--silent",
			"--show-error",
			"--retry",
			"3",
			"--connect-timeout",
			"20",
			"--max-time",
			"180",
			"--output",
			archive,
			PACKAGE.url,
		]);
		if (digest("sha512", "base64", archive) !== PACKAGE.sha512)
			throw new Error("The terminal program's package failed its checksum");
		const member = `package/bin/pi-env-darwin-${arch}/pi-env`;
		execFileSync("tar", ["-xzf", archive, "-C", temporary, member]);
		const unpacked = join(temporary, member);
		if (digest("sha256", "hex", unpacked) !== sha256)
			throw new Error("The terminal program failed its checksum");
		renameSync(unpacked, program);
		return program;
	} finally {
		rmSync(temporary, { recursive: true, force: true });
	}
}
