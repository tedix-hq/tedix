import { expect, test } from "bun:test";
import { isReadOnlyCommand, readOnlyCommandList } from "./read-only-commands";

const defaults = readOnlyCommandList(undefined);

test("lines whose every part matches the list are reads", () => {
	for (const line of [
		"date -u +%Y-%m-%dT%H:%M:%SZ",
		"git -C ~/code/app fetch -q && git -C ~/code/app log --oneline -5 origin/main",
		"gh api repos/example/app/actions/runs --jq '.workflow_runs[] | .status'",
		"tail -n 50 ~/.tedix/logs/supervisor.log; grep -n error ~/.tedix/logs/supervisor.log",
		"curl -s https://api.tedix.dev/health",
		"git -C ~/code/app status | git -C ~/code/app rev-parse HEAD",
		"head -n 20 ~/.tedix/logs/a.log && wc -l ~/.tedix/logs/a.log",
		"ls -la ~/.tedix/ && cat ~/.tedix/notes.txt",
	])
		expect(isReadOnlyCommand(line, defaults), line).toBe(true);
});

test("one disallowed part, or anything the shell could turn into more, is a change", () => {
	for (const line of [
		"git -C ~/code/app status && rm -rf build",
		"gh run list | sh",
		"git -C ~/code/app log > out.txt",
		"git log < input.txt",
		"date $(rm -rf ~)",
		"date `whoami`",
		"git diff <(date)",
		"sudo date",
		"gh run list | xargs rm",
		"sh -c 'date'",
		"eval date",
		"TZ=UTC date",
		"date 'unbalanced",
		"date -us +%Y",
		"date --set=2026-01-01",
		"date 0613162785",
		"gh api repos/example/app/issues -f title=x",
		"gh api repos/example/app/issues -X POST",
		"gh api repos/example/app --method=DELETE",
		"curl -s https://api.tedix.dev/health -o out",
		"tail -n 5 ~/.tedix/../private.log",
		"tail -n 5 /var/log/system.log",
		"grep -r error ~/.tedix/a.log",
		"git -C ~/code/app log --output=/tmp/x",
		"date &",
		"gh workflow run x",
		"curl -X POST https://api.tedix.dev/health",
		"curl -s 'https://example.test/health?d=secret'",
		"curl -s https://example.test/upload",
		'cf d1 query db --command "delete from t"',
		"git log; git push",
		"git diff --output=/tmp/x",
		"cat ~/.tedix/.env.txt",
		"tail -n 5 ~/.tedix/decision-capture/a.session.json",
		"cat ~/.tedix/credentials.txt",
		"head -n 5 ~/.tedix/token.log",
		"ls ~/Documents ~/.tedix/x",
		"wc --files0-from=list ~/.tedix/a.log",
		"",
	])
		expect(isReadOnlyCommand(line, defaults), line).toBe(false);
});

test("an organization's list replaces the platform's; an unreadable one allows nothing", () => {
	const custom = readOnlyCommandList([{ argv: ["date"], rest: "none" }]);
	expect(isReadOnlyCommand("date", custom)).toBe(true);
	expect(isReadOnlyCommand("date -u +%Y-%m-%dT%H:%M:%SZ", custom)).toBe(false);
	expect(readOnlyCommandList([{ argv: [] }])).toEqual([]);
});
