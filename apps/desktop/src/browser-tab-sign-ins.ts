/** Only this site's cookies enter the temporary tab, never the saved profile. */
export function tabSignInCookies(
	origin: string,
	saved: readonly Electron.Cookie[],
) {
	const hostname = new URL(origin).hostname;
	const cookies = new Map<string, Electron.CookiesSetDetails>();
	for (const cookie of saved) {
		const domain = cookie.domain?.replace(/^\./, "");
		if (
			!domain ||
			(hostname !== domain &&
				(cookie.hostOnly || !hostname.endsWith(`.${domain}`)))
		)
			continue;
		const path = cookie.path || "/";
		cookies.set(JSON.stringify([cookie.name, path]), {
			url: origin,
			name: cookie.name,
			value: cookie.value,
			path,
			// Omitting the domain makes the copy host-only, even for a
			// domain cookie. A sibling site can't receive the copied cookie.
			secure: true,
			httpOnly: cookie.httpOnly,
			sameSite: cookie.sameSite,
			expirationDate: cookie.expirationDate,
		});
	}
	return [...cookies.values()];
}
