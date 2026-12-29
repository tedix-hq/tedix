import { parseSync } from "oxc-parser";

/**
 * Every Phosphor icon carries all six line weights. Tedix OS draws regular,
 * bold and fill; the icons listed here also use one of the others. The rest is
 * left out of the build, which halves the icon code every page loads.
 */
const EXTRA_WEIGHTS: Readonly<Record<string, readonly string[]>> = {
	light: ["FileText"],
	// Large file icons take their picture from a table of file kinds.
	duotone: [
		"File",
		"FileCsv",
		"FileDoc",
		"FileJs",
		"FilePdf",
		"FilePpt",
		"FileText",
		"FileXls",
		"Image",
		"LockKey",
		"MarkdownLogo",
		"MonitorPlay",
		"MusicNotes",
		"PresentationChart",
		"Table",
		"VideoCamera",
	],
};
const LEFT_OUT = ["thin", "light", "duotone"];
const DEFINITION =
	/@phosphor-icons[\\/]react[\\/]dist[\\/]defs[\\/](\w+)\.es\.js$/;
const ICON_BASE =
	/@phosphor-icons[\\/]react[\\/]dist[\\/]lib[\\/]IconBase\.es\.js$/;

export function withoutUnusedWeights(icon: string, code: string): string {
	const cuts: [start: number, end: number][] = [];
	const { program } = parseSync(`${icon}.js`, code);
	for (const node of program.body) {
		if (node.type !== "VariableDeclaration") continue;
		const init = node.declarations[0]?.init;
		const list = init?.type === "NewExpression" ? init.arguments[0] : undefined;
		if (list?.type !== "ArrayExpression") continue;
		list.elements.forEach((entry, index) => {
			const weight =
				entry?.type === "ArrayExpression" ? entry.elements[0] : undefined;
			if (
				!entry ||
				weight?.type !== "Literal" ||
				!LEFT_OUT.includes(String(weight.value)) ||
				EXTRA_WEIGHTS[String(weight.value)]?.includes(icon)
			)
				return;
			cuts.push([entry.start, list.elements[index + 1]?.start ?? entry.end]);
		});
	}
	return cuts.reduceRight(
		(text, [start, end]) => text.slice(0, start) + text.slice(end),
		code,
	);
}

export function phosphorWeights() {
	return {
		name: "os-phosphor-weights",
		transform(code: string, id: string) {
			const file = id.split("?")[0]!;
			// A weight that was left out draws the regular icon, never a gap.
			if (ICON_BASE.test(file)) {
				const next = code.replace(
					/\b(\w+)\.get\(([^()]*)\)(?=\s*\n?\s*\);)/,
					'$1.get($2) ?? $1.get("regular")',
				);
				if (next === code) throw new Error("Phosphor's IconBase has changed");
				return { code: next, map: null };
			}
			const icon = DEFINITION.exec(file)?.[1];
			return icon
				? { code: withoutUnusedWeights(icon, code), map: null }
				: null;
		},
	};
}
