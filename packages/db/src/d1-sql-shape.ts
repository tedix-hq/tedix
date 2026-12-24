function quotedEnd(sql: string, start: number, quote: string, last: number) {
	if (start >= last) return -1;
	let end = sql.indexOf(quote, start + 1);
	// A doubled quote is escaped only if another closing quote is available.
	while (end + 1 < last && sql[end + 1] === quote) {
		end = sql.indexOf(quote, end + 2);
	}
	return end + 1;
}

// Keep quoted identifiers, but remove literals and comments even in raw SQL.
export function d1SqlShape(sql: string): string {
	const inlineToken =
		/--[^\r\n]*|\b(?:0x[\da-f]+|\d+(?:\.\d*)?(?:e[+-]?\d+)?)\b/iy;
	// Check closing delimiters before searching so an unmatched opener never
	// scans the rest of the statement. Successful searches consume their span.
	const lastQuote = {
		"'": sql.lastIndexOf("'"),
		'"': sql.lastIndexOf('"'),
		"`": sql.lastIndexOf("`"),
	};
	const lastBracket = sql.lastIndexOf("]");
	const lastBlockEnd = sql.lastIndexOf("*/");
	const chunks: string[] = [];
	let keptFrom = 0;
	for (let index = 0; index < sql.length;) {
		const char = sql[index];
		const blob = (char === "x" || char === "X") && sql[index + 1] === "'";
		const quote = blob ? "'" : char;
		let end = -1;
		let keep = false;
		if (quote === "'" || quote === '"' || quote === "`") {
			end = quotedEnd(sql, blob ? index + 1 : index, quote, lastQuote[quote]);
			keep = quote !== "'";
		} else if (char === "[") {
			if (index < lastBracket) end = sql.indexOf("]", index + 1) + 1;
			keep = true;
		} else if (char === "/" && sql[index + 1] === "*") {
			if (index + 2 <= lastBlockEnd) end = sql.indexOf("*/", index + 2) + 2;
		} else {
			inlineToken.lastIndex = index;
			if (inlineToken.test(sql)) end = inlineToken.lastIndex;
		}
		if (end === -1) {
			index++;
			continue;
		}
		if (!keep) {
			chunks.push(sql.slice(keptFrom, index), "?");
			keptFrom = end;
		}
		index = end;
	}
	chunks.push(sql.slice(keptFrom));
	return chunks.join("");
}
