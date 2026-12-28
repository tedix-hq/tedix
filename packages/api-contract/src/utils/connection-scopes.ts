import type { ConnectionCredentialProfile } from "../schemas/connection-provider-templates";

const GOOGLE_SCOPE_PREFIX = "https://www.googleapis.com/auth/";

/**
 * Google treats each short OpenID name and its URL as the same permission, and
 * may grant one spelling when the other was requested.
 */
const GOOGLE_SCOPE_ALIASES = new Map([
	["email", `${GOOGLE_SCOPE_PREFIX}userinfo.email`],
	["profile", `${GOOGLE_SCOPE_PREFIX}userinfo.profile`],
]);

const GOOGLE_IDENTITY_SCOPES = [
	"openid",
	`${GOOGLE_SCOPE_PREFIX}userinfo.email`,
	`${GOOGLE_SCOPE_PREFIX}userinfo.profile`,
];

const google = (...names: string[]) =>
	names.map((name) => `${GOOGLE_SCOPE_PREFIX}${name}`);
const FULL_MAIL = "https://mail.google.com/";
const EDIT_MAIL = [...google("gmail.modify"), FULL_MAIL];
const READ_CALENDARS = google("calendar", "calendar.readonly");
const READ_EVENTS = [
	...READ_CALENDARS,
	...google("calendar.events", "calendar.events.readonly"),
];

/**
 * Wider Google permissions that also allow what a narrower one does, from the
 * authorization section of each method in Google's API reference.
 */
const GOOGLE_WIDER_SCOPES = new Map(
	Object.entries({
		"drive.file": google("drive"),
		documents: google("drive"),
		"documents.readonly": google("drive", "drive.readonly"),
		presentations: google("drive"),
		"presentations.readonly": google("drive", "drive.readonly"),
		spreadsheets: google("drive"),
		"spreadsheets.readonly": google("drive", "drive.readonly"),
		"gmail.modify": [FULL_MAIL],
		"gmail.readonly": EDIT_MAIL,
		"gmail.labels": EDIT_MAIL,
		"gmail.compose": EDIT_MAIL,
		"gmail.send": [...google("gmail.compose"), ...EDIT_MAIL],
		"calendar.events": google("calendar"),
		"calendar.events.readonly": READ_EVENTS,
		"calendar.events.freebusy": READ_CALENDARS,
		"calendar.calendarlist.readonly": READ_CALENDARS,
	}).map(([name, wider]) => [`${GOOGLE_SCOPE_PREFIX}${name}`, wider]),
);

function canonicalScope(scope: string): string {
	return GOOGLE_SCOPE_ALIASES.get(scope) ?? scope;
}

export function isGoogleApiScope(scope: string): boolean {
	return (
		scope.startsWith(GOOGLE_SCOPE_PREFIX) ||
		scope === "https://mail.google.com/"
	);
}

/** Permission only to know who the person is, such as their name and picture. */
export function isIdentityScope(scope: string): boolean {
	return GOOGLE_IDENTITY_SCOPES.includes(canonicalScope(scope));
}

/** Google permissions beyond knowing who the person is, such as Docs or Drive. */
export function isGoogleDataScope(scope: string): boolean {
	return isGoogleApiScope(scope) && !isIdentityScope(scope);
}

/**
 * Does a granted scope satisfy a required one?
 *
 * Either both name the same permission, the granted scope is the read/write
 * parent of a required `.readonly` scope, or Google accepts it instead.
 * Google issues `.../auth/documents` for an app that asked for
 * `.../auth/documents.readonly`; rejecting that strictly broader grant makes
 * every tool fail "Connection credential not found" although the person
 * already consented to more.
 */
function scopeSatisfies(granted: string, required: string): boolean {
	const requiredScope = canonicalScope(required);
	const READONLY_SUFFIX = ".readonly";
	return (
		canonicalScope(granted) === requiredScope ||
		(requiredScope.endsWith(READONLY_SUFFIX) &&
			granted === requiredScope.slice(0, -READONLY_SUFFIX.length)) ||
		Boolean(GOOGLE_WIDER_SCOPES.get(requiredScope)?.includes(granted))
	);
}

/** Required scopes that no granted scope covers, in their declared order. */
export function missingConnectionScopes(
	required: readonly string[],
	granted: readonly string[],
): string[] {
	return required.filter(
		(scope) => !granted.some((held) => scopeSatisfies(held, scope)),
	);
}

/**
 * Add every identity scope a Google provider declares to a consent request.
 *
 * The connection status checks the declared identity scopes, so a request that
 * leaves one out (for example `profile`) produces a sign-in that succeeds but
 * never shows its identity as complete. Other providers are returned unchanged.
 */
export function withGoogleIdentityScopes(
	scopes: readonly string[],
	provider: {
		availableScopes?: readonly string[];
		credentialProfile?: ConnectionCredentialProfile | null;
	},
): string[] {
	const declared = [
		...(provider.availableScopes ?? []),
		...(provider.credentialProfile?.scopeGroups?.flatMap(
			(group) => group.scopes,
		) ?? []),
		...(provider.credentialProfile?.defaultScopes ?? []),
	];
	if (![...scopes, ...declared].some(isGoogleApiScope))
		return [...new Set(scopes)];
	const identity = GOOGLE_IDENTITY_SCOPES.flatMap((required) =>
		missingConnectionScopes([required], scopes).length
			? (declared.find((scope) => canonicalScope(scope) === required) ?? [])
			: [],
	);
	return [...new Set([...identity, ...scopes])];
}
