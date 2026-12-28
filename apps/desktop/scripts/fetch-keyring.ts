/**
 * Puts the macOS Keychain module in `out/keyring` for both processor types.
 * A download is refused unless it is exactly the pinned package.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

const VERSION = "2.1.3";
/** The registry's own `dist.integrity` for each package. */
const SHA512 = {
	arm64:
		"RbSmAu6bZbcdv24GB07/zG7Tosf/+7nQwgjCahAGMHkjkNZw8Uekq/KXlCsmQrFDhyat4ezbGjQ09a0xa7wZhA==",
	x64: "X8MWJ+5cgnwkl1RplvHhLxPcc2y9OtEu1vmmqZU7/DG0DkxiXv+sWBcVu2hlhqlZmFUobfqwvp+EFtH6INVIFg==",
};

const root = join(import.meta.dir, "..");
const cache = join(root, "node_modules", ".cache", "tedix-keyring", VERSION);
const out = join(root, "out", "keyring");
mkdirSync(cache, { recursive: true });
mkdirSync(out, { recursive: true });

for (const [arch, expected] of Object.entries(SHA512)) {
	const name = `keyring-darwin-${arch}`;
	const archive = join(cache, `${name}.tgz`);
	const matches = () =>
		existsSync(archive) &&
		createHash("sha512").update(readFileSync(archive)).digest("base64") ===
			expected;
	if (!matches()) {
		const part = `${archive}.${process.pid}.part`;
		execFileSync("curl", [
			"--fail",
			"--silent",
			"--show-error",
			"--max-time",
			"120",
			"--output",
			part,
			`https://registry.npmjs.org/@napi-rs/${name}/-/${name}-${VERSION}.tgz`,
		]);
		renameSync(part, archive);
		if (!matches()) throw new Error(`${name} failed its checksum.`);
	}
	writeFileSync(
		join(out, `keyring.darwin-${arch}.node`),
		execFileSync(
			"tar",
			["-xzOf", archive, `package/keyring.darwin-${arch}.node`],
			{ maxBuffer: 16 * 1024 * 1024 },
		),
		{ mode: 0o755 },
	);
}
