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

test("judges each commit with the bare origin's policy, including changes removed before the tip", () => {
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
	copyFileSync(join(import.meta.dir, "../..", policy), join(repo, policy));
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
	const write = (path: string, text = "export {};") => {
		mkdirSync(join(repo, path, ".."), { recursive: true });
		writeFileSync(join(repo, path), `${text}\n`);
	};
	const base = commit("Base");
	candidate("push", "-q", "origin", "main");
	for (const path of [
		"docs/public/billing.md",
		"apps/os/src/components/work-approval-dialog.tsx",
		"apps/cms/templates/blog/src/styles/theme.css",
		"apps/cms/templates/portfolio/src/components/ProjectCard.astro",
		"apps/api/src/services/memory-search-filter.test.ts",
		// Listed by name after a full read.
		"apps/api/src/lib/ooxml/presentation-image.ts",
	])
		write(path);
	const ordinary = commit("Change everyday areas");
	const reason = (head: string, risk = "low") =>
		assignedPublishReviewReason({
			repo,
			base,
			head,
			workItemId,
			session,
			risk,
		});
	expect(reason(ordinary)).toBeUndefined();
	expect(reason(ordinary, "critical")).toContain("risk");
	for (const path of [
		// Ordinary server, database and shared code, also beside a listed file.
		"apps/api/src/services/memory-search-filter.ts",
		"apps/api/src/lib/ooxml/docx-images.ts",
		"packages/db/src/queries/app-reads.ts",
		"packages/api-contract/src/utils/deck-ask.ts",
		"packages/new-area/src/rows.ts",
		"scripts/local-reset.ts",
		// Website theme files that load content on the server for each visit.
		"apps/cms/templates/portfolio/src/pages/work/index.astro",
		"apps/cms/templates/portfolio/src/components/blocks/SelectedWork.astro",
		"apps/cms/templates/tedix/src/layouts/Base.astro",
		// Screens and tests that protect something themselves.
		"apps/os/src/worker.ts",
		"apps/os/src/lib/step-up-auth.ts",
		"apps/os/src/components/workspace-share-dialog.tsx",
		"apps/os/src/components/app-runtime-sandbox.tsx",
		"packages/cli/src/agent-traits.test.ts",
		"apps/api/src/services/workspace-runner-turn.test.ts",
		"docs/public/agent-guide.md",
		"docs/public/live-checks.md",
	]) {
		write(path);
		expect(reason(commit(`Change ${path}`))).toContain(path);
		candidate("switch", "-q", "--detach", ordinary);
	}
	const context = "apps/api/src/rpc/context.ts";
	write(context);
	const sensitive = commit("Edit who may call");
	candidate("rm", "-q", context);
	expect(reason(commit("Undo it"))).toContain(context);
	expect(reason(sensitive)).toContain(context);
	candidate("switch", "-q", "--detach", ordinary);
	writeFileSync(join(repo, "mystery.txt"), "Unknown area\n");
	writeFileSync(
		join(repo, policy),
		'{"version":1,"review":[{"pattern":"^never$","reason":"unused"}],"everyday":[".*"]}',
	);
	expect(reason(commit("Replace policy and add an unknown file"))).toContain(
		"Not in an everyday area",
	);
	expect(git("--git-dir", origin, "rev-parse", "main")).toBe(base);
}, 30_000);
