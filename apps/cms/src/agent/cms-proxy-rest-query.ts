export function localeQuery(
	args: Record<string, unknown>,
): Record<string, string> {
	const locale = args.locale;
	return typeof locale === "string" && locale.length > 0 ? { locale } : {};
}

// Entry locking (Emdash 0.38): a write against a locked entry 409s unless the
// caller opts in per-call. DELETE has no body, so it rides the query string.
export function lockQuery(
	args: Record<string, unknown>,
): Record<string, string> {
	const q = localeQuery(args);
	if (args.overrideLock === true) q.overrideLock = "true";
	return q;
}

export function contentListQueryParams(
	a: Record<string, unknown>,
): Record<string, string> {
	const q: Record<string, string> = {};
	if (a.q) q.q = String(a.q);
	if (a.status) q.status = String(a.status);
	if (a.limit) q.limit = String(a.limit);
	if (a.cursor) q.cursor = String(a.cursor);
	if (a.orderBy) q.orderBy = String(a.orderBy);
	if (a.order) q.order = String(a.order);
	if (a.locale) q.locale = String(a.locale);
	if (a.authorId) q.authorId = String(a.authorId);
	if (a.dateField && (a.dateFrom || a.dateTo)) {
		q.dateField = String(a.dateField);
		if (a.dateFrom) q.dateFrom = String(a.dateFrom);
		if (a.dateTo) q.dateTo = String(a.dateTo);
	}
	return q;
}
