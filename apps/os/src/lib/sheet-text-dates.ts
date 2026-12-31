export type DateOrder = "ymd" | "dmy" | "mdy";
export type DateParts = [year: number, month: number, day: number];

function validDate(year: number, month: number, day: number): DateParts[] {
	if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return [];
	const date = new Date(0);
	date.setUTCFullYear(year, month - 1, day);
	return date.getUTCMonth() === month - 1 ? [[year, month, day]] : [];
}

export function readDates(
	text: string,
	order: DateOrder,
	requireOrder = false,
): DateParts[] {
	const iso = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})$/.exec(text);
	if (iso) return validDate(Number(iso[1]), Number(iso[3]), Number(iso[4]));
	if (requireOrder && order === "ymd") return [];
	const local = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{4})$/.exec(text);
	if (!local) return [];
	const first = Number(local[1]);
	const second = Number(local[3]);
	const year = Number(local[4]);
	const monthFirst = validDate(year, first, second);
	const dayFirst = validDate(year, second, first);
	if (first === second) return monthFirst;
	if (requireOrder) return order === "dmy" ? dayFirst : monthFirst;
	return order === "dmy"
		? [...dayFirst, ...monthFirst]
		: [...monthFirst, ...dayFirst];
}
