/** Text and quoted sheet names, which hold no function names. */
const QUOTED = String.raw`"(?:[^"]|"")*(?:"|$)|'(?:[^']|'')+'`;
const PREFIXED = new RegExp(`${QUOTED}|(?:_xlfn\\.|_xlws\\.)+`, "gi");
const CALL = new RegExp(
	`${QUOTED}|(?<![\\p{L}\\p{N}_.])[A-Z][A-Z0-9.]*(?=\\s*\\()`,
	"giu",
);

/**
 * Excel and Google Sheets write functions newer than Excel 2007 with a prefix
 * in an .xlsx file. People type, and Tedix calculates, the plain name.
 */
export function plainFunctionNames(formula: string): string {
	return formula.replace(PREFIXED, (match) =>
		/^["']/.test(match) ? match : "",
	);
}

const NEWER_FUNCTIONS = new Set(
	`ACOT ACOTH AGGREGATE ARABIC BASE BETA.DIST BETA.INV BINOM.DIST
	BINOM.DIST.RANGE BINOM.INV BITAND BITLSHIFT BITOR BITRSHIFT BITXOR
	CEILING.MATH CHISQ.DIST CHISQ.DIST.RT CHISQ.INV CHISQ.INV.RT CHISQ.TEST
	COMBINA CONCAT CONFIDENCE.NORM CONFIDENCE.T COT COTH COVARIANCE.P
	COVARIANCE.S CSC CSCH DAYS DECIMAL EXPON.DIST F.DIST F.DIST.RT F.INV
	F.INV.RT F.TEST FLOOR.MATH FORECAST.LINEAR FORMULATEXT GAMMA GAMMA.DIST
	GAMMA.INV GAMMALN.PRECISE GAUSS HYPGEOM.DIST IFNA IFS ISFORMULA ISOWEEKNUM
	LET LOGNORM.DIST LOGNORM.INV MAXIFS MINIFS MODE.MULT MODE.SNGL MUNIT
	NEGBINOM.DIST NORM.DIST NORM.INV NORM.S.DIST NORM.S.INV NUMBERVALUE
	PDURATION PERCENTILE.EXC PERCENTILE.INC PERCENTRANK.EXC PERCENTRANK.INC
	PERMUTATIONA PHI POISSON.DIST QUARTILE.EXC QUARTILE.INC RANDARRAY RANK.AVG
	RANK.EQ RRI SEC SECH SEQUENCE SHEET SHEETS SKEW.P SORTBY STDEV.P STDEV.S
	SWITCH T.DIST T.DIST.2T T.DIST.RT T.INV T.INV.2T T.TEST TEXTJOIN UNICHAR
	UNICODE UNIQUE VAR.P VAR.S WEIBULL.DIST XLOOKUP XMATCH XOR Z.TEST`.split(
		/\s+/,
	),
);

/** The same formula as an .xlsx file has to hold it, or Excel shows #NAME?. */
export function excelFunctionNames(formula: string): string {
	return formula.replace(CALL, (match) => {
		const name = match.toUpperCase();
		if (name === "FILTER" || name === "SORT") return `_xlfn._xlws.${name}`;
		return NEWER_FUNCTIONS.has(name) ? `_xlfn.${name}` : match;
	});
}

/** The functions a formula calls, in capitals. */
export function calledFunctions(formula: string): string[] {
	return Array.from(formula.matchAll(CALL), ([name]) =>
		name.toUpperCase(),
	).filter((name) => !/^["']/.test(name));
}
