import { expect, it } from "vite-plus/test";
import rootPackageJson from "../../../package.json";
import packageJson from "../package.json";

// Pre-1.0 SDK minor releases can break compatibility; patch bumps are routine.
function minorLine(version: string): string {
	const line = version.match(/(\d+\.\d+)\.\d+/)?.[1];
	if (!line) throw new Error(`Missing SDK version in ${version}`);
	return line;
}

it("keeps the Code Mode peer and development SDK on the same minor line", () => {
	const sdk = "@cloudflare/codemode";
	const declared = packageJson.devDependencies[sdk];
	const version =
		declared === "catalog:" ? rootPackageJson.catalog[sdk] : declared;

	expect(minorLine(packageJson.peerDependencies[sdk])).toBe(minorLine(version));
});
