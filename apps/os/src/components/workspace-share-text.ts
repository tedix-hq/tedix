import type {
	OsAffectedCollaborator,
	OsCollaboratorRole,
	OsCollaboratorTarget,
} from "@tedix/api-contract/schemas/os-collaborators";
import { OS_LAUNCHER_ORIGIN } from "@/account/launcher-routing";
import { errorMessage } from "@/lib/orpc-error";
import { sourceLabel } from "@/lib/workspace-sources";
import { resolveOsTenant } from "@/shared/os-tenant";

export const ROLE_LABEL: Record<OsCollaboratorRole, string> = {
	use: "Can use",
	build: "Can build",
};

export function workspaceShareUrl(
	origin: string,
	workspaceId: string,
	key: string,
): string {
	return `${origin}/shared/workspace/${encodeURIComponent(workspaceId)}#share=${encodeURIComponent(key)}`;
}

/** The launcher lets guests sign in with their own account, without joining the host tenant. */
export function workspaceAddress(origin: string, workspaceId: string): string {
	const base =
		origin && resolveOsTenant(new URL(origin).hostname).kind === "local"
			? origin
			: OS_LAUNCHER_ORIGIN;
	return `${base}/shared/workspace/${encodeURIComponent(workspaceId)}`;
}

/** The addresses typed or pasted into the invite field, each one once. */
export function parseInviteEmails(text: string): string[] {
	const seen = new Set<string>();
	const emails: string[] = [];
	for (const part of text.split(/[\s,;]+/)) {
		const key = part.toLowerCase();
		if (!part || seen.has(key)) continue;
		seen.add(key);
		emails.push(part);
	}
	return emails;
}

/** Why one address could not be added, naming that address. */
export function inviteFailureText(email: string, error: unknown): string {
	const message = errorMessage(error, "").trim();
	if (!message) return `Couldn't add ${email}.`;
	return message.includes("that email")
		? message.replace("that email", email)
		: `${email}: ${message}`;
}

export function personLabel(person: {
	name: string | null;
	email: string | null;
}) {
	return person.name ?? person.email ?? "Someone";
}

export function initials(label: string): string {
	const parts = label
		.replace(/@.*$/, "")
		.split(/[\s._-]+/)
		.filter(Boolean);
	const letters = parts.slice(0, 2).map((part) => part[0] ?? "");
	return letters.join("").toUpperCase() || "?";
}

/** One sentence per consequence, so the confirm says exactly who changes. */
export function removalConsequences(
	affected: readonly OsAffectedCollaborator[],
	target: OsCollaboratorTarget,
): { removed: OsAffectedCollaborator[]; downgraded: OsAffectedCollaborator[] } {
	const others = affected.filter(
		(person) => target.kind !== "user" || person.userId !== target.userId,
	);
	return {
		removed: others.filter((person) => person.newRole === null),
		downgraded: others.filter((person) => person.newRole !== null),
	};
}

export function errorText(error: unknown, fallback: string): string {
	return errorMessage(error, fallback);
}

/** After a role change, name anyone else whose access fell with it. */
export function knockOnText(
	affected: readonly OsAffectedCollaborator[],
	changedUserId?: string,
): string | null {
	const others = affected.filter((person) => person.userId !== changedUserId);
	if (others.length === 0) return null;
	return `${others
		.map(
			(person) =>
				`${personLabel(person)} ${
					person.newRole
						? `now ${ROLE_LABEL[person.newRole].toLowerCase()}`
						: "lost access"
				}`,
		)
		.join("; ")}.`;
}

/**
 * What General access says while no link is on. Everyone in the organization
 * already builds in an organization workspace, so "only people invited"
 * would contradict the list of people above it.
 */
export function restrictedAccessLabel(
	visibility: "org" | "private" | undefined,
	organization: string,
): string {
	return visibility === "org"
		? `Everyone in ${organization}, and people invited`
		: "Only people invited";
}

export type ConnectedSource = {
	id: string;
	name: string | null;
	providerId: string;
	personal: boolean;
	files: number;
	apps: number;
};

/** The muted line under a connected source: whose account, and what uses it. */
export function connectedSourceDetail(source: ConnectedSource): string {
	const uses = [
		source.files > 0
			? `${source.files} ${source.files === 1 ? "file" : "files"}`
			: null,
		source.apps > 0
			? `${source.apps} ${source.apps === 1 ? "app" : "apps"}`
			: null,
	].filter(Boolean);
	return [
		sourceLabel(source.providerId),
		source.personal
			? "one person's own account"
			: "shared organization account",
		uses.length > 0 ? `used by ${uses.join(" and ")}` : null,
	]
		.filter(Boolean)
		.join(" · ");
}
