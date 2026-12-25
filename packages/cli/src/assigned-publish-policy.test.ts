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
	const write = (path: string, text: string) => {
		mkdirSync(join(repo, path, ".."), { recursive: true });
		writeFileSync(join(repo, path), `${text}\n`);
	};
	// The server decides who may do these things, so the screens are everyday.
	for (const [path, text] of [
		["docs/public/billing.md", "Charges."],
		[
			"apps/os/src/components/work-approval-dialog.tsx",
			"void osApi.approvals.respond({ id });",
		],
		[
			"apps/os/src/components/workspace-share-dialog.tsx",
			"void osApi.workItems.delete({ id });",
		],
		["apps/api/src/lib/ooxml/xlsx.ts", "export {};"],
		["packages/auth/src/session.test.ts", "export {};"],
	] as const)
		write(path, text);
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
	expect(await reason(ordinary)).toBeUndefined();
	expect(await reason(ordinary, "critical")).toContain("risk");
	for (const path of [
		"packages/auth/src/session.ts",
		"apps/api/src/rpc/context.ts",
		"apps/api/src/services/organization-approvals.ts",
		"packages/db/src/queries/billing/account.ts",
		// Their names do not say that they decide who sees or changes something.
		"apps/api/src/services/memory-search-filter.ts",
		"apps/workspace-do/src/workspace-do-wiring.ts",
		"packages/db/src/queries/app-aggregate-sources.ts",
		"apps/os/src/widgets/frame.ts",
		"packages/cli/src/agent-traits.ts",
		"packages/cli/src/agent-traits.test.ts",
		"packages/new-area/src/rows.ts",
	]) {
		write(path, "export {};");
		expect(await reason(commit(`Add ${path}`))).toContain(path);
		candidate("switch", "-q", "--detach", ordinary);
	}
	const context = "apps/api/src/rpc/context.ts";
	write(context, "export {};");
	const sensitive = commit("Edit who may call");
	candidate("rm", "-q", context);
	expect(await reason(commit("Undo it"))).toContain(context);
	expect(await reason(sensitive)).toContain(context);
	candidate("switch", "-q", "--detach", ordinary);
	writeFileSync(join(repo, "mystery.txt"), "Unknown area\n");
	writeFileSync(
		join(repo, policy),
		'{"version":1,"review":[{"pattern":"^never$","reason":"unused"}],"everyday":[".*"]}',
	);
	expect(
		await reason(commit("Replace policy and add an unknown file")),
	).toContain("Not in an everyday area");
	expect(git("--git-dir", origin, "rev-parse", "main")).toBe(base);
}, 30_000);
