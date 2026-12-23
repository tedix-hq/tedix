import { test, expect } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packageScratch } from "./package-scratch";

test("a later build reaps only old, owned scratch after SIGKILL and SIGTERM cleans up directly", async () => {
	const root = mkdtempSync(join(tmpdir(), "desktop-scratch-test-"));
	const spawn = () =>
		Bun.spawn(
			[
				process.execPath,
				"-e",
				`
		import { packageScratch } from ${JSON.stringify(join(import.meta.dir, "package-scratch.ts"))};
		console.log(packageScratch("local", ${JSON.stringify(root)}).path);
		setInterval(() => {}, 1000);
	`,
			],
			{ stdout: "pipe" },
		);
	const live = spawn();
	const killed = spawn();
	async function ready(child: ReturnType<typeof spawn>) {
		const { value } = await child.stdout.getReader().read();
		const path = new TextDecoder().decode(value).trim();
		expect(path.startsWith(root + "/tedix-local-package-")).toBe(true);
		return path;
	}
	try {
		const [active, abandoned] = await Promise.all([ready(live), ready(killed)]);
		killed.kill("SIGKILL");
		await killed.exited;
		packageScratch("desktop", root).cleanup();
		expect(existsSync(abandoned)).toBe(true);
		const legacy = mkdtempSync(join(root, "tedix-local-package-"));
		const link = join(root, "tedix-desktop-package-abcdef");
		symlinkSync(legacy, link);
		const invalid = mkdtempSync(join(root, "tedix-desktop-package-"));
		writeFileSync(join(invalid, ".tedix-package-owner"), "{}");
		for (const path of [active, abandoned, legacy, invalid]) {
			for (const file of readdirSync(path)) utimesSync(join(path, file), 1, 1);
			utimesSync(path, 1, 1);
		}
		packageScratch("desktop", root).cleanup();
		expect([active, abandoned, legacy, link, invalid].map(existsSync)).toEqual([
			true,
			false,
			true,
			true,
			true,
		]);
		live.kill("SIGTERM");
		await live.exited;
		expect(existsSync(active)).toBe(false);
	} finally {
		for (const child of [live, killed])
			if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
		rmSync(root, { recursive: true, force: true });
	}
});
