const COLORS = [
	"#d93025",
	"#1a73e8",
	"#188038",
	"#a65a00",
	"#9334e6",
	"#007b83",
	"#c2185b",
];

/** The color a person has in a file: their caret and what they suggest. */
export function personColor(key: string): string {
	let sum = 0;
	for (const letter of key) sum = (sum * 31 + letter.charCodeAt(0)) >>> 0;
	return COLORS[sum % COLORS.length]!;
}
