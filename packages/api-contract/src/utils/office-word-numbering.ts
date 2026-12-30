import {
	attr,
	childElements,
	firstDescendant,
	firstChild,
	type XmlElement,
} from "./office-xml";

const value = (parent: XmlElement | undefined, name: string) => {
	const child = parent && firstChild(parent, name);
	return child && attr(child, "val");
};

function indexBy(elements: XmlElement[], attribute: string) {
	const index = new Map<string, XmlElement>();
	for (const element of elements) {
		const key = attr(element, attribute);
		if (key !== undefined) index.set(key, element);
	}
	return index;
}

function integer(raw: string | undefined) {
	const number = raw === undefined ? NaN : Number(raw);
	return Number.isInteger(number) && Math.abs(number) <= 2_147_483_647
		? number
		: undefined;
}

function formatNumber(number: number, format: string | undefined): string {
	if (number > 0 && number <= 3_999) {
		if (format === "upperLetter" || format === "lowerLetter") {
			const base = format === "upperLetter" ? 65 : 97;
			return String.fromCharCode(base + ((number - 1) % 26)).repeat(
				Math.ceil(number / 26),
			);
		}
		if (format === "upperRoman" || format === "lowerRoman") {
			let roman = "";
			const digits = [
				[1000, "M"],
				[900, "CM"],
				[500, "D"],
				[400, "CD"],
				[100, "C"],
				[90, "XC"],
				[50, "L"],
				[40, "XL"],
				[10, "X"],
				[9, "IX"],
				[5, "V"],
				[4, "IV"],
				[1, "I"],
			] as const;
			for (const [amount, symbol] of digits) {
				roman += symbol.repeat(Math.floor(number / amount));
				number %= amount;
			}
			return format === "upperRoman" ? roman : roman.toLowerCase();
		}
	}
	return format === "decimalZero"
		? String(number).padStart(2, "0")
		: String(number);
}

interface Level {
	start: number;
	format: string;
	text: string;
	style?: string;
	restart: number;
	legal: boolean;
}

type BuiltinListStyle = { format: "bullet" | "number"; level: number };

function levelDefinition(
	level: XmlElement | undefined,
	override: XmlElement | undefined,
	index: number,
): Level | undefined {
	const definition = (override && firstChild(override, "lvl")) ?? level;
	if (!definition) return undefined;
	const format = value(definition, "numFmt") ?? "decimal";
	const restart = integer(value(definition, "lvlRestart"));
	return {
		start:
			integer(value(override, "startOverride")) ??
			integer(value(definition, "start")) ??
			0,
		format,
		text: value(definition, "lvlText")?.slice(0, 255) ?? "",
		style: value(definition, "pStyle"),
		restart:
			restart !== undefined && restart >= 0 && restart <= index
				? restart - 1
				: index - 1,
		legal:
			!!firstChild(definition, "isLgl") &&
			!/^(0|false|off)$/i.test(value(definition, "isLgl") ?? ""),
	};
}

/** Resolve the visible label in document order, including inherited list styles. */
export function wordNumbering(styles: XmlElement, numbering: XmlElement) {
	const styleRoot = firstDescendant(styles, "styles") ?? styles;
	const numberingRoot = firstDescendant(numbering, "numbering") ?? numbering;
	const paragraphStyles = childElements(styleRoot, "style").filter(
		(style) => attr(style, "type") === "paragraph",
	);
	const defaultStyle = paragraphStyles.find((style) =>
		/^(1|true|on)$/i.test(attr(style, "default") ?? ""),
	);
	const stylesById = indexBy(paragraphStyles, "styleId");
	const inherited = new Map<
		string,
		{ id: string; style: string } | undefined
	>();
	const listStyles = new Map<string, BuiltinListStyle | undefined>();
	const abstracts = indexBy(
		childElements(numberingRoot, "abstractNum"),
		"abstractNumId",
	);
	const lists = new Map<
		string,
		{ levels: Array<Level | undefined>; counts: Array<number | undefined> }
	>();
	for (const instance of childElements(numberingRoot, "num")) {
		const id = attr(instance, "numId");
		const abstract = abstracts.get(value(instance, "abstractNumId") ?? "");
		if (!id || !abstract) continue;
		const levels = indexBy(childElements(abstract, "lvl"), "ilvl");
		const overrides = indexBy(childElements(instance, "lvlOverride"), "ilvl");
		lists.set(id, {
			levels: Array.from({ length: 9 }, (_, index) =>
				levelDefinition(
					levels.get(String(index)),
					overrides.get(String(index)),
					index,
				),
			),
			counts: [],
		});
	}

	function styleNumbering(styleId: string) {
		const visited = new Set<string>();
		let current: string | undefined = styleId;
		let result: { id: string; style: string } | undefined;
		while (current && !visited.has(current)) {
			if (inherited.has(current)) {
				result = inherited.get(current);
				break;
			}
			visited.add(current);
			const style = stylesById.get(current);
			const properties = style && firstChild(style, "pPr");
			const id = value(properties && firstChild(properties, "numPr"), "numId");
			if (id !== undefined) {
				result = { id, style: current };
				break;
			}
			current = value(style, "basedOn");
		}
		for (const id of visited) inherited.set(id, result);
		return result;
	}

	function builtinListStyle(styleId: string) {
		const visited = new Set<string>();
		let current: string | undefined = styleId;
		let result: BuiltinListStyle | undefined;
		while (current && !visited.has(current)) {
			if (listStyles.has(current)) {
				result = listStyles.get(current);
				break;
			}
			visited.add(current);
			const style = stylesById.get(current);
			const name = value(style, "name") ?? current;
			const match = /^list\s*(bullet|number)(?:\s*([2-5]))?$/i.exec(name);
			if (match) {
				result = {
					format: match[1]?.toLowerCase() === "bullet" ? "bullet" : "number",
					level: Number(match[2] ?? 1) - 1,
				};
				break;
			}
			current = value(style, "basedOn");
		}
		for (const id of visited) listStyles.set(id, result);
		return result;
	}

	return (paragraph: XmlElement) => {
		const properties = firstChild(paragraph, "pPr");
		const styleId =
			value(properties, "pStyle") ??
			(defaultStyle && attr(defaultStyle, "styleId"));
		const direct = properties && firstChild(properties, "numPr");
		const styled = styleId ? styleNumbering(styleId) : undefined;
		const id = value(direct, "numId") ?? styled?.id;
		if (!id || id === "0") return;
		const list = lists.get(id);
		if (!list) return;
		// A paragraph style's ilvl is ignored; the numbering definition links
		// the style to its level via pStyle. Direct ilvl takes precedence.
		const styleLevel = list.levels.findIndex(
			(level) => level?.style && level.style === styleId,
		);
		const inheritedLevel =
			styleLevel < 0 && styled?.id === id
				? list.levels.findIndex((level) => level?.style === styled.style)
				: -1;
		const index =
			integer(value(direct, "ilvl")) ?? Math.max(0, styleLevel, inheritedLevel);
		const level = list.levels[index];
		if (!level) return;
		const number = (list.counts[index] ?? level.start - 1) + 1;
		list.counts[index] = number;
		for (let next = index + 1; next < list.levels.length; next++)
			if (list.levels[next]?.restart === index) list.counts[next] = undefined;
		if (level.format === "none" || !level.text) return;
		// Word's built-in sub-list styles can use separate numbering instances
		// at level zero. Keep that instance for labels and counters, and use the
		// style's level for the editable list structure.
		const builtIn =
			index === 0 && styleId ? builtinListStyle(styleId) : undefined;
		const nativeLevel =
			builtIn?.format === (level.format === "bullet" ? "bullet" : "number")
				? builtIn.level
				: index;
		if (level.format === "bullet")
			return { label: "•", native: { id, level: nativeLevel, label: "•" } };
		const label = level.text
			.replace(/%([1-9])/g, (_, digit: string) => {
				const referenced = Number(digit) - 1;
				const definition = list.levels[referenced];
				if (!definition || referenced > index) return "";
				return formatNumber(
					list.counts[referenced] ?? definition.start,
					level.legal ? "decimal" : definition.format,
				);
			})
			.slice(0, 255);
		return {
			label,
			...(level.text.includes(`%${index + 1}`) &&
			number > 0 &&
			number <= 2_147_483_647
				? { native: { id, level: nativeLevel, label, number } }
				: {}),
		};
	};
}
