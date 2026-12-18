import { FactoryBuildError } from "./factory-build-error";

export interface FactoryOwnerCandidate {
	id: string;
	slug: string;
	name: string;
	displayName: string | null;
	createdAt: string | null;
	/** An operator tedi (org_admin or platform_admin profile). */
	operator: boolean;
}

/** Words an agent uses for "the org's default tedi". Home is not itself a tedi. */
const DEFAULT_OWNER_ALIASES = new Set(["home", "default", "tedi"]);
/** Words for "the calling tedi", falling back to the default. */
const CALLER_OWNER_ALIASES = new Set(["me", "self", "myself"]);
const MAX_LISTED_OWNERS = 20;

function ownerLabel(tedi: FactoryOwnerCandidate): string {
	const name = tedi.displayName || tedi.name;
	return name && name !== tedi.slug ? `${tedi.slug} (${name})` : tedi.slug;
}

/**
 * The org's default tedi: its oldest operator (org_admin, as the first tedi
 * is provisioned, or platform_admin), else the oldest active tedi.
 */
export function defaultFactoryOwner(
	candidates: readonly FactoryOwnerCandidate[],
): FactoryOwnerCandidate | null {
	const oldestFirst = [...candidates].sort((a, b) =>
		(a.createdAt ?? "").localeCompare(b.createdAt ?? ""),
	);
	return oldestFirst.find((tedi) => tedi.operator) ?? oldestFirst[0] ?? null;
}

/**
 * Resolve `ownerTedi`: omitted or "me" is the calling tedi, else the default;
 * "home" or "default" is the org's default tedi; anything else matches an id,
 * slug or name. A miss names the valid choices so the caller can retry.
 */
export function resolveFactoryOwner(
	ref: string | undefined,
	candidates: readonly FactoryOwnerCandidate[],
	callerTediId: string | null,
): { id: string; name: string } {
	const pick = (tedi: FactoryOwnerCandidate) => ({
		id: tedi.id,
		name: tedi.displayName || tedi.name,
	});
	if (candidates.length === 0) {
		throw new FactoryBuildError(
			"BAD_REQUEST",
			"This organization has no active tedi to own the factory; create one first.",
		);
	}
	const fallback = defaultFactoryOwner(candidates);
	const wanted = ref?.trim().toLowerCase() ?? "";
	if (!wanted || CALLER_OWNER_ALIASES.has(wanted)) {
		const caller = candidates.find((tedi) => tedi.id === callerTediId);
		if (caller) return pick(caller);
		if (fallback) return pick(fallback);
	}
	if (DEFAULT_OWNER_ALIASES.has(wanted) && fallback) {
		const exact = candidates.find((tedi) => tedi.slug.toLowerCase() === wanted);
		return pick(exact ?? fallback);
	}
	const exact = candidates.find(
		(tedi) =>
			tedi.id.toLowerCase() === wanted || tedi.slug.toLowerCase() === wanted,
	);
	if (exact) return pick(exact);
	const named = candidates.filter(
		(tedi) =>
			tedi.name.toLowerCase() === wanted ||
			(tedi.displayName ?? "").toLowerCase() === wanted,
	);
	const [only] = named;
	if (named.length === 1 && only) return pick(only);
	const choices = (named.length > 1 ? named : candidates)
		.slice(0, MAX_LISTED_OWNERS)
		.map(ownerLabel)
		.join(", ");
	const more =
		named.length <= 1 && candidates.length > MAX_LISTED_OWNERS
			? `, and ${candidates.length - MAX_LISTED_OWNERS} more`
			: "";
	const reason =
		named.length > 1
			? `"${ref}" names ${named.length} tedis; pass a slug`
			: `No active tedi "${ref}" in this organization`;
	throw new FactoryBuildError(
		"BAD_REQUEST",
		`${reason}. Valid ownerTedi slugs: ${choices}${more}. Or omit ownerTedi to use the default tedi${fallback ? ` "${fallback.slug}"` : ""}.`,
	);
}
