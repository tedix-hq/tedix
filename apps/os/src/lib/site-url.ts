export function parseSiteUrl(value: string): URL | null {
	const url = URL.parse(value);
	return url?.protocol === "https:" || url?.protocol === "http:" ? url : null;
}
