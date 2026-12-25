import { expect, onTestFinished, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assignedPublishReviewReason } from "./assigned-publish-policy";

test("judges each commit with the bare origin's policy, including changes removed before the tip", async () => {
	const root = mkdtempSync(join(tmpdir(), "assigned-publish-policy-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const origin = join(root, "origin.git");
	const repo = join(root, "candidate");
	const git = (...args: string[]) =>
		execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
			cwd: root,
			encoding: "utf8",
		}).trim();
	git("init", "-q", "--bare", "-b", "main", origin);
	git("init", "-q", "-b", "main", repo);
	const candidate = (...args: string[]) => git("-C", repo, ...args);
	candidate("remote", "add", "origin", origin);
	candidate("config", "user.name", "Example");
	candidate("config", "user.email", "test@example.org");
	const policy = "scripts/dev/assigned-publish-policy.json";
	mkdirSync(join(repo, "scripts/dev"), { recursive: true });
	copyFileSync(join(import.meta.dir, "../../..", policy), join(repo, policy));
	const workItemId = crypto.randomUUID();
	const session = "tedi:fixture";
	const commit = (message: string) => {
		candidate("add", ".");
		candidate(
			"commit",
			"-qm",
			`${message}\n\nWork-Item: ${workItemId}\nAgent-Session: ${session}`,
		);
		return candidate("rev-parse", "HEAD");
	};
	const base = commit("Base");
	candidate("push", "-q", "origin", "main");
	mkdirSync(join(repo, "docs/public"), { recursive: true });
	writeFileSync(join(repo, "docs/public/tables.md"), "Add a row.\n");
	mkdirSync(join(repo, "apps/os/src/routes/_session"), { recursive: true });
	writeFileSync(
		join(repo, "apps/os/src/routes/_session/tables.tsx"),
		"export {};\n",
	);
	mkdirSync(join(repo, "packages/tables/src"), { recursive: true });
	writeFileSync(join(repo, "packages/tables/src/rows.test.ts"), "export {};\n");
	const ordinary = commit("Explain table rows");
	const reason = (head: string, risk = "low") =>
		assignedPublishReviewReason({
			repo,
			base,
			head,
			workItemId,
			session,
			risk,
		});
	expect(await reason(ordinary)).toBeUndefined();
	expect(await reason(ordinary, "critical")).toContain("risk");
	writeFileSync(join(repo, "docs/public/billing.md"), "Charges.\n");
	const sensitive = commit("Edit billing");
	candidate("rm", "-q", "docs/public/billing.md");
	expect(await reason(commit("Restore billing"))).toContain("billing.md");
	expect(await reason(sensitive)).toContain("billing.md");
	candidate("switch", "-q", "--detach", ordinary);
	writeFileSync(join(repo, "mystery.txt"), "Unknown area\n");
	writeFileSync(
		join(repo, policy),
		'{"version":1,"review":[{"pattern":"^never$","reason":"unused"}],"everyday":[".*"]}',
	);
	expect(
		await reason(commit("Replace policy and add an unknown file")),
	).toContain("Unclassified path");
	expect(git("--git-dir", origin, "rev-parse", "main")).toBe(base);
});
