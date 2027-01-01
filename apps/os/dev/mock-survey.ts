import type {
	OsOutput,
	OsOutputRevision,
} from "@tedix/api-contract/schemas/os-output-content";
import { rowRanges } from "@tedix/api-contract/utils/sheet-changes";
import { spreadsheetColumnLabel } from "@tedix/api-contract/utils/workbook-column-labels";
import { sheetSourceHref } from "../src/lib/sheet-source-link";

export const surveyPrompt = /^\s*analy[sz]e (?:the |this )?survey\b/i;

const themes = [
	{
		label: "Handovers",
		pattern: /\b(?:hand[ -]?overs?|hand[ -]?offs?|chang(?:es?|ing) hands)\b/i,
	},
	{
		label: "Search",
		pattern: /\b(?:search\w*|find(?:ing)?|look(?:ing)? up)\b/i,
	},
	{ label: "Approvals", pattern: /\b(?:approv\w*|sign[ -]?off)\b/i },
];

function sheetIdFromPrompt(text: string): string | null {
	const link = /\/(?:outputs|workspace)\/[^\s<>)]+/.exec(text)?.[0];
	if (!link) return null;
	// The pasted URL supplies only an ID; never fetch its origin.
	const url = new URL(link, "http://localhost");
	const id = url.pathname.startsWith("/outputs/")
		? url.pathname.slice("/outputs/".length)
		: url.searchParams.get("workpiece")?.match(/^output:(.+)$/)?.[1];
	return id && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)
		? id
		: null;
}

function markdownText(text: string): string {
	return text.replace(/[\\`*_[\]{}<>~!|&]/g, "\\$&").replace(/\r?\n/g, " ");
}

export async function analyzeSurvey(workspaceId: string, text: string) {
	const outputId = sheetIdFromPrompt(text);
	if (!outputId)
		return "Paste the link to the fictional survey Sheet in this workspace after “Analyze the survey”.";

	const port = Number(process.env.TEDIX_LOCAL_OS_PORT ?? 3030);
	const response = await fetch(
		`http://localhost:${port}/api/rpc/osWorkspaces/outputs/get`,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ json: { outputId, workspaceId } }),
			redirect: "error",
			signal: AbortSignal.timeout(5_000),
		},
	);
	if (!response.ok) throw new Error("Could not read the saved survey Sheet.");
	const {
		json: { output, currentRevision },
	} = (await response.json()) as {
		json: { output: OsOutput; currentRevision: OsOutputRevision };
	};
	const { content, revision } = currentRevision;
	if (
		output.workspaceId !== workspaceId ||
		output.status !== "active" ||
		content.kind !== "sheet"
	)
		throw new Error("Use an active survey Sheet in this workspace.");

	const sheetIndex = content.workbook.sheets.findIndex(
		({ id }) => id === content.workbook.activeSheetId,
	);
	const sheet = content.workbook.sheets[sheetIndex];
	const headers =
		sheet?.rows[0]?.map((cell) =>
			String(cell?.value ?? "")
				.trim()
				.toLowerCase(),
		) ?? [];
	const teamColumn = headers.indexOf("team");
	const commentColumn = headers.indexOf("comment");
	if (
		!sheet ||
		!headers.includes("score") ||
		teamColumn < 0 ||
		commentColumn < 0
	)
		throw new Error(
			"The active survey tab needs Score, Team and Comment headers in row 1.",
		);

	const answers = sheet.rows.slice(1).flatMap((row, index) => {
		const team = row[teamColumn]?.value;
		const comment = row[commentColumn]?.value;
		if (
			typeof team !== "string" ||
			!team.trim() ||
			typeof comment !== "string" ||
			!comment.trim()
		)
			return [];
		const theme =
			themes.find(({ pattern }) => pattern.test(comment))?.label ?? "Other";
		return [{ row: index + 2, team: team.trim(), comment, theme }];
	});
	if (!answers.length)
		return `No survey responses with a team and a comment in version ${revision}.`;

	const column = spreadsheetColumnLabel(commentColumn);
	const cite = (first: number, last = first) => {
		const range =
			first === last
				? `${column}${first}`
				: `${column}${first}:${column}${last}`;
		const focus = new URLSearchParams({
			view: "read",
			cell: `${revision}:${sheetIndex}:${first - 1}:${commentColumn}`,
		});
		return `[${range}](${sheetSourceHref({ outputId, revision })}&${focus})`;
	};
	const count = (group: typeof answers) =>
		`${group.length} (${rowRanges(group.map(({ row }) => row))
			.ranges.map(([first, last]) => cite(first, last))
			.join(", ")})`;
	const labels = [...themes.map(({ label }) => label), "Other"];
	const groups = labels
		.map((label) => ({
			label,
			rows: answers.filter(({ theme }) => theme === label),
		}))
		.filter(({ rows }) => rows.length > 0)
		.sort((left, right) => right.rows.length - left.rows.length);
	const teamNames = [...new Set(answers.map(({ team }) => team))];
	const quotes = groups.slice(0, 3).map(({ label, rows }) => {
		const leadingTeam = teamNames
			.map((team) => rows.filter((answer) => answer.team === team))
			.sort((left, right) => right.length - left.length)[0]!;
		const answer = leadingTeam[0]!;
		return `- ${label}: “${markdownText(answer.comment)}” — ${markdownText(answer.team)}, ${cite(answer.row)}`;
	});

	return [
		`**Survey summary · version ${revision}**`,
		"",
		`Analyzed ${count(answers)} responses in the saved Sheet. This local exercise uses keyword rules and no model.`,
		"",
		...groups.map(({ label, rows }) => `- **${label}:** ${count(rows)}`),
		"",
		"**Counts by team**",
		"",
		...teamNames.flatMap((team) => {
			const rows = answers.filter((answer) => answer.team === team);
			return [
				`- **${markdownText(team)}:** ${count(rows)} total`,
				...groups.flatMap(({ label }) => {
					const matches = rows.filter(({ theme }) => theme === label);
					return matches.length ? [`  - ${label}: ${count(matches)}`] : [];
				}),
			];
		}),
		"",
		"**Quotes**",
		"",
		...quotes,
	].join("\n");
}
