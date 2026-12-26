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
	const write = (path: string, text: string) => {
		mkdirSync(join(repo, path, ".."), { recursive: true });
		writeFileSync(join(repo, path), `${text}\n`);
	};
	const memoryFilter = "apps/api/src/services/memory-search-filter.ts";
	write(memoryFilter, 'if (fact.visibility === "org") return true;');
	const base = commit("Base");
	candidate("push", "-q", "origin", "main");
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
		// Naming a sensitive thing, or passing it on, decides nothing.
		[
			"apps/api/src/lib/ooxml/presentation-image.ts",
			"// The viewer crops it.\nconst id = `${element.id}-stripe`;",
		],
		[
			"apps/api/src/services/feed-row.ts",
			'import type { Grant } from "./machine-grants";\nconst row = { visibility: app.visibility, note: "Needs approval (403)" };',
		],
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
	expect(reason(ordinary)).toBeUndefined();
	expect(reason(ordinary, "critical")).toContain("risk");
	for (const [path, text = "export {};"] of [
		["packages/auth/src/session.ts"],
		["apps/api/src/rpc/context.ts"],
		["apps/api/src/services/organization-approvals.ts"],
		["packages/db/src/queries/billing/account.ts"],
		["apps/os/src/widgets/frame.ts"],
		["packages/cli/src/agent-traits.ts"],
		["packages/cli/src/agent-traits.test.ts"],
		["packages/new-area/src/rows.ts"],
		// Their names look ordinary, but their code decides or carries it out.
		[
			"apps/workspace-do/src/workspace-do-wiring.ts",
			"const access = workspaceSessionAccess(session);",
		],
		[
			"packages/db/src/queries/app-reads.ts",
			"where(eq(apps.organizationId, organizationId));",
		],
		[
			"apps/api/src/services/feed-loader.ts",
			'import { readableFeeds } from "./feed-visibility";',
		],
		[
			"apps/api/src/services/feed-notice.ts",
			"const note = `See ${canRead(viewer) ? `all` : `none`}`; // for the viewer",
		],
		["apps/api/src/services/feed-sweep.ts", "await db.delete(feeds);"],
		// The base version had the rule that this change removes.
		[memoryFilter],
	] as const) {
		write(path, text);
		expect(reason(commit(`Change ${path}`))).toContain(path);
		candidate("switch", "-q", "--detach", ordinary);
	}
	const context = "apps/api/src/rpc/context.ts";
	write(context, "export {};");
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
