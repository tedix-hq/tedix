/**
 * Puts the macOS Keychain module in `out/keyring` for both processor types.
 * A download is refused unless it is exactly the pinned package.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { archiveCache, downloadArchive } from "./download-archive";

const VERSION = "2.1.3";
/** The registry's own `dist.integrity` for each package. */
const SHA512 = {
	arm64:
		"RbSmAu6bZbcdv24GB07/zG7Tosf/+7nQwgjCahAGMHkjkNZw8Uekq/KXlCsmQrFDhyat4ezbGjQ09a0xa7wZhA==",
	x64: "X8MWJ+5cgnwkl1RplvHhLxPcc2y9OtEu1vmmqZU7/DG0DkxiXv+sWBcVu2hlhqlZmFUobfqwvp+EFtH6INVIFg==",
};

const out = join(import.meta.dir, "..", "out", "keyring");
mkdirSync(out, { recursive: true });

for (const [arch, integrity] of Object.entries(SHA512)) {
	const name = `keyring-darwin-${arch}`;
	const archive = await downloadArchive(
		`https://registry.npmjs.org/@napi-rs/${name}/-/${name}-${VERSION}.tgz`,
		`sha512:${Buffer.from(integrity, "base64").toString("hex")}`,
		archiveCache,
	);
	writeFileSync(
		join(out, `keyring.darwin-${arch}.node`),
		execFileSync("tar", ["-xzOf", "-", `package/keyring.darwin-${arch}.node`], {
			input: archive,
			maxBuffer: 16 * 1024 * 1024,
		}),
		{ mode: 0o755 },
	);
}
