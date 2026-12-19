export const same = (a: unknown, b: unknown) =>
	typeof a === "string" && typeof b === "string"
		? a.toLowerCase() === b.toLowerCase()
		: a === b;
const compare = (a: unknown, b: unknown): number => {
	if (typeof a !== typeof b) return Number.NaN;
	if (typeof a === "number" && typeof b === "number") return a - b;
	return String(a).toLowerCase().localeCompare(String(b).toLowerCase());
};
function matches(value: unknown, target: unknown): boolean {
	if (typeof target !== "string") return same(value, target);
	if (typeof value !== "string") return false;
	const pattern: Array<{ literal: string } | { wildcard: "any" | "many" }> = [];
	const source = Array.from(target);
	for (let i = 0; i < source.length; i += 1) {
		const character = source[i]!;
		if (
			character === "~" &&
			i + 1 < source.length &&
			"*?~".includes(source[i + 1]!)
		) {
			pattern.push({ literal: source[++i]!.toLowerCase() });
		} else if (character === "*") {
			pattern.push({ wildcard: "many" });
		} else if (character === "?") {
			pattern.push({ wildcard: "any" });
		} else pattern.push({ literal: character.toLowerCase() });
	}
	const text = Array.from(value.toLowerCase());
	let p = 0;
	let t = 0;
	let star = -1;
	let retry = 0;
	const isWildcard = (
		token: (typeof pattern)[number] | undefined,
		kind: "any" | "many",
	) => !!token && "wildcard" in token && token.wildcard === kind;
	while (t < text.length) {
		const token = pattern[p];
		if (
			isWildcard(token, "any") ||
			(token && "literal" in token && token.literal === text[t])
		) {
			p += 1;
			t += 1;
		} else if (isWildcard(token, "many")) {
			star = p;
			retry = t;
			p += 1;
		} else if (star >= 0) {
			p = star + 1;
			retry += 1;
			t = retry;
		} else return false;
	}
	while (isWildcard(pattern[p], "many")) p += 1;
	return p === pattern.length;
}
export function criteriaMatches(value: unknown, criterion: unknown): boolean {
	if (typeof criterion !== "string") return same(value, criterion);
	if (criterion === "") return value == null || value === "";
	const comparison = /^(<=|>=|<>|=|<|>)(.*)$/.exec(criterion);
	if (!comparison) return matches(value, criterion);
	const operator = comparison[1]!;
	const text = comparison[2]!;
	let order: number;
	if (text.trim() === "") {
		order = value == null || value === "" ? 0 : 1;
	} else {
		const targetNumber = Number(text);
		const valueNumber =
			value == null || value === ""
				? 0
				: typeof value === "number"
					? value
					: Number(String(value).replaceAll(",", "").replace(/%$/, ""));
		if (Number.isFinite(targetNumber) && Number.isFinite(valueNumber))
			order = valueNumber - targetNumber;
		else if (typeof value === "string")
			order = value.toLowerCase().localeCompare(text.toLowerCase());
		else return false;
	}
	switch (operator) {
		case "=":
			return order === 0;
		case "<>":
			return order !== 0;
		case "<":
			return order < 0;
		case "<=":
			return order <= 0;
		case ">":
			return order > 0;
		default:
			return order >= 0;
	}
}
export function matchIndex(
	target: unknown,
	values: unknown[],
	mode: number,
): number {
	if (mode === 0) return values.findIndex((value) => matches(value, target));
	let found = -1;
	for (let i = 0; i < values.length; i++) {
		const order = compare(values[i], target);
		if (mode > 0 ? order <= 0 : order >= 0) found = i;
	}
	return found;
}
