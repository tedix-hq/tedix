import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openCleanFiles } from "./clean-file-cache";
import { detachedGitEnv } from "./oss/git-env";

test("only the same file under the same rules stays clean", () => {
	const root = mkdtempSync(join(tmpdir(), "clean-files-"));
	try {
		const git = (...args: string[]) => {
			const result = spawnSync("git", args, {
				cwd: root,
				encoding: "utf8",
				env: detachedGitEnv(),
			});
			if (result.status !== 0) throw new Error(result.stderr);
		};
		const write = (path: string, text: string) =>
			writeFileSync(join(root, path), text);
		const open = (policy = "one") =>
			openCleanFiles({
				root,
				name: "fixture",
				scanner: pathToFileURL(join(root, "lint.ts")).href,
				policy,
			});
		git("init", "-q");
		write("lint.ts", 'import { rule } from "./rule";\n');
		write("rule.ts", "export const rule = 1;\n");
		write("a.ts", "clean\n");
		write("b.ts", "finding\n");
		git("add", ".");
		write("untracked.ts", "clean\n");

		const first = open();
		expect(first.has("a.ts")).toBe(false);
		first.add("a.ts", readFileSync(join(root, "a.ts")));
		first.add("untracked.ts", readFileSync(join(root, "untracked.ts")));
		first.save();
		expect(open().has("a.ts")).toBe(true);
		expect(open().has("b.ts")).toBe(false);
		expect(open().has("untracked.ts")).toBe(false);
		expect(open("two").has("a.ts")).toBe(false);

		const duringEdit = open();
		expect(duringEdit.has("b.ts")).toBe(false);
		write("b.ts", "clean\n");
		const inspectedBytes = readFileSync(join(root, "b.ts"));
		expect(inspectedBytes.toString("utf8")).toBe("clean\n");
		write("b.ts", "finding\n");
		duringEdit.add("b.ts", inspectedBytes);
		duringEdit.save();
		expect(open().has("b.ts")).toBe(false);

		write("a.ts", "wrong\n");
		expect(open().has("a.ts")).toBe(false);
		git("add", "a.ts");
		expect(open().has("a.ts")).toBe(false);
		write("a.ts", "clean\n");
		git("add", "a.ts");
		expect(open().has("a.ts")).toBe(true);

		// The scanner's import changed, so its old verdicts mean nothing.
		write("rule.ts", "export const rule = 2;\n");
		expect(open().has("a.ts")).toBe(false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
