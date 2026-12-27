import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vite-plus/test";
import type { TediConfig } from "../../../types";

vi.mock("@cloudflare/sandbox", () => ({
	ProcessWaitTimeoutError: class extends Error {},
}));
vi.mock("cloudflare:workers", () => ({
	DurableObject: class {},
	RpcTarget: class {},
	tracing: { enterSpan: (_name: string, run: () => unknown) => run() },
}));

import {
	parseWorkstationPreparation,
	workstationPreparationCommand,
} from "./prepare-command";

// Every command on every computer runs this script first, so a shell mistake in
// it blocks them all. Run the real script against a real home and repository.
it("prepares identity, credentials and the checkout in one real shell command", () => {
	const home = mkdtempSync(join(tmpdir(), "tedix-prepare-"));
	const repos = "/home/tedi/workstation/repos/acme/app";
	const workdir = repos.replace("/home/tedi", home);
	const env = { PATH: `${home}/bin:${process.env.PATH}`, HOME: home };
	const git = (...args: string[]) =>
		execFileSync("git", args, { env, encoding: "utf8" }).trim();
	const prepare = () => {
		const result = spawnSync(
			"bash",
			[
				"-c",
				workstationPreparationCommand(
					{
						displayName: "Ana's Tedi; touch /tmp/never",
						slug: "ana",
						secrets: { GITHUB_PAT: "github-token" },
					} as unknown as TediConfig,
					repos,
				).replaceAll("/home/tedi", home),
			],
			{ cwd: home, env, encoding: "utf8" },
		);
		expect(result.status, result.stderr).toBe(0);
		return parseWorkstationPreparation(result.stdout);
	};
	try {
		mkdirSync(join(home, "bin"));
		mkdirSync(join(home, ".config/gh"), { recursive: true });
		writeFileSync(join(home, "bin/gh"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
		writeFileSync(join(home, ".tedix-container-placement"), "placement-1\n");
		writeFileSync(join(home, ".git-credentials"), "legacy");
		writeFileSync(join(home, ".config/gh/hosts.yml"), "legacy");

		const empty = prepare();
		expect(empty).toMatchObject({
			checkoutSha: null,
			containerPlacementId: "placement-1",
			tools: {
				gh: { ok: false },
				git: { ok: true, version: expect.stringContaining("git version") },
			},
		});
		expect(git("config", "--global", "user.name")).toBe(
			"Ana's Tedi; touch /tmp/never",
		);
		expect(git("config", "--global", "user.email")).toBe("ana@tedix.tech");
		expect(existsSync(join(home, ".git-credentials"))).toBe(false);
		expect(existsSync(join(home, ".config/gh/hosts.yml"))).toBe(false);
		const proof = join(home, ".tedix-body-generation.env");
		expect(statSync(proof).mode & 0o777).toBe(0o600);

		git("init", "--quiet", workdir);
		expect(prepare().checkoutSha).toBeNull();
		git("-C", workdir, "commit", "--quiet", "--allow-empty", "-m", "start");
		const head = git("-C", workdir, "rev-parse", "HEAD");
		expect(prepare().checkoutSha).toBe(head);

		// A clone or a recorded failure still owns the checkout.
		for (const marker of ["sync-process", "sync-error"]) {
			writeFileSync(`${workdir}.${marker}.json`, "{}");
			expect(prepare().checkoutSha).toBeNull();
			rmSync(`${workdir}.${marker}.json`);
		}
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
