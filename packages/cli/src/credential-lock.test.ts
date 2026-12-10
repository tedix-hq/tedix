import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireCredentialLock, credentialLockPath } from "./credential-lock";

function configDir(): string {
	return mkdtempSync(join(tmpdir(), "tedix-credential-lock-"));
}

/** One attempt, no waiting: the lock is either free now or refused. */
function tryLock(workspace: string, dir: string) {
	return acquireCredentialLock(workspace, { configDir: dir, waitMs: 0 });
}

describe("credential renewal lock", () => {
	test("a killed owner is recovered without stealing a live owner", async () => {
		const dir = configDir();
		const modulePath = new URL("./credential-lock.ts", import.meta.url)
			.pathname;
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`import { acquireCredentialLock } from ${JSON.stringify(modulePath)}; await acquireCredentialLock("tedix", { configDir: ${JSON.stringify(dir)}, waitMs: 0 }); console.log("held"); setInterval(() => {}, 1000);`,
			],
			{ stdout: "pipe" },
		);
		const reader = child.stdout.getReader();
		await reader.read();
		expect(await tryLock("tedix", dir)).toBeNull();
		child.kill("SIGKILL");
		await child.exited;
		const recovered = await acquireCredentialLock("tedix", {
			configDir: dir,
			waitMs: 1000,
			pollMs: 5,
		});
		expect(recovered).not.toBeNull();
		recovered?.release();
	});

	// A workspace name is stored config, not a literal path component.
	test("a workspace name cannot escape the lock directory", () => {
		const dir = configDir();
		const path = credentialLockPath("../../etc/evil", dir);
		expect(path.startsWith(join(dir, "locks"))).toBe(true);
		expect(path).not.toContain("..");
	});
});
