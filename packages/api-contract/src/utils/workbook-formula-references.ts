const COLUMN = /\$?[A-Z]{1,3}/.source;
const ROW = /\$?[1-9]\d*/.source;
const CELL = `${COLUMN}${ROW}`;
const COLON = /\s*:\s*/.source;

const SHEET = /(?:'(?:[^']|'')+'|[A-Z_][\w. ]*)!/.source;
const ADDRESS = [
	`${CELL}(?:${COLON}(?:${CELL}|${COLUMN}))?`,
	`${COLUMN}${COLON}${COLUMN}(?:${ROW})?`,
	`${ROW}${COLON}${ROW}`,
].join("|");

// Consume quoted text as a unit so addresses inside it stay literal.
export const FORMULA_REFERENCE = new RegExp(
	String.raw`"(?:[^"]|"")*(?:"|$)|(?<![\w.$:\[\]'!])(${SHEET})?(${ADDRESS})(?![\w.$:\[(!])`,
	"gi",
);

export const FORMULA_COLUMN_ENDPOINT = new RegExp(
	`^(${COLUMN})(${ROW})?$`,
	"i",
);
export const FORMULA_ROW_ENDPOINT = new RegExp(`^${ROW}$`);
export const FORMULA_BOUNDED_REFERENCE = new RegExp(
	`^${CELL}(?:${COLON}${CELL})?$`,
	"i",
);
export const FORMULA_RANGE_SEPARATOR = /\s*:\s*/;
