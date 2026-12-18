import { CodeBlock } from "@/components/kumo/code";

export function workspaceSkillDraftDiff(base: string, next: string): string {
	if (base === next) return "No changes.";
	const before = base.split("\n"),
		after = next.split("\n");
	let prefix = 0,
		suffix = 0;
	while (
		prefix < before.length &&
		prefix < after.length &&
		before[prefix] === after[prefix]
	)
		prefix++;
	while (
		suffix < before.length - prefix &&
		suffix < after.length - prefix &&
		before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
	)
		suffix++;
	const lines = [
		...before.slice(Math.max(0, prefix - 2), prefix).map((line) => `  ${line}`),
		...before.slice(prefix, before.length - suffix).map((line) => `- ${line}`),
		...after.slice(prefix, after.length - suffix).map((line) => `+ ${line}`),
		...after
			.slice(after.length - suffix, after.length - suffix + 2)
			.map((line) => `  ${line}`),
	];
	return (
		lines.slice(0, 500).join("\n") +
		(lines.length > 500
			? "\n… Preview limited to 500 lines. Open the saved draft to read its full instructions and automation."
			: "")
	);
}

export function DraftDiff({ base, next }: { base: string; next: string }) {
	return (
		<div className="max-h-72 min-w-0 overflow-auto" aria-label="Draft changes">
			<CodeBlock code={workspaceSkillDraftDiff(base, next)} lang="diff" />
		</div>
	);
}
