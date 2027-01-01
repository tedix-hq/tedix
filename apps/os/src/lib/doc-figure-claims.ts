export type FigureLink = { label: string; href: string };

export type DocFigureRange = {
	title: string;
	tab: string;
	rows: string[][];
	cells: (FigureLink & { contributors: FigureLink[] })[];
};

const month =
	/\b(january|february|march|april|may|june|july|august|september|october|november|december|januar|februar|märz|mai|juni|juli|oktober|dezember)\b/giu;
const germanMonths: Record<string, string> = {
	januar: "january",
	februar: "february",
	märz: "march",
	mai: "may",
	juni: "june",
	juli: "july",
	oktober: "october",
	dezember: "december",
};
const normalize = (text: string) =>
	text.trim().replace(/\s+/gu, " ").toLowerCase();
const monthsIn = (text: string) =>
	new Set(
		[...normalize(text).matchAll(month)].map(
			([name]) => germanMonths[name] ?? name,
		),
	);
const annual = /\b(?:annual|yearly|jahres(?:summe|gesamt)?|jährlich)\b/iu;
const sourcePeriod = /\b(?:monthly|monatlich)\b/iu;
const metricName = (name: string) =>
	normalize(
		name
			.replace(month, "")
			.replace(annual, "")
			.replace(/\s+(?:in|for|im|für)$/iu, ""),
	);
const plainNumber = /^[+\-−]?\d+(?:\.\d+)?$/u;

export function reviewDocFigures(
	passages: { text: string; position: number }[],
	ranges: DocFigureRange[],
) {
	const candidates = ranges.flatMap(({ title, tab, rows, cells }) => {
		const period = monthsIn(tab);
		const sourceMonths =
			period.size || annual.test(tab) ? period : monthsIn(title);
		const monthly = sourcePeriod.test(tab) || sourcePeriod.test(title);
		return rows.flatMap(([label, value], row) => {
			const name = normalize(label ?? "");
			const cell = cells[row];
			if (!name || !cell) return [];
			const labelMonths = monthsIn(name);
			const explicitAnnual = annual.test(name);
			const months =
				labelMonths.size || explicitAnnual ? labelMonths : sourceMonths;
			const metric = metricName(name);
			return [
				{
					name,
					metric,
					months,
					value: value ?? "",
					cell,
					isAnnual:
						explicitAnnual ||
						(!months.size && (annual.test(tab) || annual.test(title))),
					monthly: !explicitAnnual && monthly,
				},
			];
		});
	});
	return passages.flatMap(({ text, position }, paragraph) => {
		const historical = /^\s*(?:historical|historisch)\s*:\s*/iu.exec(text);
		const start = historical?.[0].length ?? 0;
		// Review numeric statements even when their wording or units prevent a match.
		const statements = text
			.slice(start)
			.matchAll(/([^\n]+?)(?:[.!?;](?=\s|$)|,(?=\s+\p{L})|\n|$)/gu);
		const claims = [];
		for (const statement of statements) {
			const raw = statement[1]!;
			const phrase = raw.trim();
			if (!/\d/u.test(phrase)) continue;
			const claim = {
				phrase,
				position: position + start + statement.index + raw.indexOf(phrase),
				paragraph: paragraph + 1,
			};
			if (historical) {
				claims.push({ ...claim, status: "historical" as const });
				continue;
			}
			const parts =
				/^([\p{L}][^:=]*?)(?:\s*[:=]\s*|\s+(?:is|was|are|were|of|ist|war|sind|waren)\s+)(?:[$€£]\s*)?([+\-−]?\d[\s\S]*)$/iu.exec(
					phrase,
				);
			const reportValue = parts?.[2]?.trim() ?? "";
			if (
				!parts ||
				!plainNumber.test(reportValue) ||
				!Number.isFinite(toNumber(reportValue))
			) {
				claims.push({ ...claim, status: "unsupported" as const });
				continue;
			}
			const name = normalize(
				parts[1]!.replace(/^(?:the (?:reported )?|der |die |das )/iu, ""),
			);
			const months = monthsIn(name);
			const isAnnual = annual.test(name);
			const metric = metricName(name);
			const matches = new Map(
				candidates
					.filter((source) => {
						if (months.size === 1)
							return (
								!isAnnual &&
								source.months.size === 1 &&
								source.months.has([...months][0]!) &&
								source.metric === metric
							);
						if (source.months.size || source.monthly) return false;
						return isAnnual
							? source.isAnnual && source.metric === metric
							: source.name === name ||
									(source.isAnnual && source.metric === metric);
					})
					.map((source) => [source.cell.href, source]),
			);
			const source = matches.values().next().value;
			if (matches.size > 1 || months.size > 1)
				claims.push({ ...claim, status: "ambiguous" as const });
			else if (!source) claims.push({ ...claim, status: "missing" as const });
			else if (
				!plainNumber.test(source.value) ||
				!Number.isFinite(toNumber(source.value))
			)
				claims.push({ ...claim, status: "nonNumeric" as const });
			else
				claims.push({
					...claim,
					status: "checked" as const,
					reportValue,
					sheetValue: source.value,
					matches: toNumber(reportValue) === toNumber(source.value),
					cell: source.cell,
				});
		}
		return claims;
	});
}

function toNumber(value: string) {
	return Number(value.replace("−", "-"));
}

export type DocFigureClaim = ReturnType<typeof reviewDocFigures>[number];
