// Keep quoted identifiers, but remove literals and comments even in raw SQL.
const SQL_TOKENS =
	/"(?:""|[^"])*"|`(?:``|[^`])*`|\[(?:[^\]])*\]|(?:x)?'(?:''|[^'])*'|--[^\r\n]*|\/\*[\s\S]*?\*\/|\b(?:0x[\da-f]+|\d+(?:\.\d*)?(?:e[+-]?\d+)?)\b/gi;

export function d1SqlShape(sql: string): string {
	return sql.replace(SQL_TOKENS, (token) =>
		/^["`\[]/.test(token) ? token : "?",
	);
}
