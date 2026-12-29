import type {
	OsCollaboratorLink,
	OsCollaboratorRole,
	OsInviteSuggestion,
} from "@tedix/api-contract/schemas/os-collaborators";
import type {
	AccessChoice,
	InviteResult,
	WorkspaceAccessProps,
} from "@/components/workspace-access-types";
import {
	parseInviteEmails,
	personLabel,
	restrictedAccessLabel,
} from "@/components/workspace-share-text";

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function inviteAddress(person: OsInviteSuggestion): string {
	return person.principalKind === "tedi" ? person.userId : person.email;
}

export function collectInviteAddresses(
	picked: readonly OsInviteSuggestion[],
	email: string,
	visibility: WorkspaceAccessProps["visibility"],
) {
	const inherited = picked.filter(
		(person) => visibility === "org" && person.principalKind === "user",
	);
	const members = new Set(
		inherited.map((person) => person.email.toLowerCase()),
	);
	// Chosen people first, then whatever was typed or pasted, each address once.
	const inviteEmails = parseInviteEmails(
		[...picked.map(inviteAddress), email].join(" "),
	).filter((address) => !members.has(address.toLowerCase()));
	return { inherited, inviteEmails };
}

export function resolveInviteTarget(
	picked: readonly OsInviteSuggestion[],
	address: string,
) {
	const tedi = picked.find(
		(person) => person.principalKind === "tedi" && person.userId === address,
	);
	// A tedi is chosen by name; its id means nothing to a person.
	if (tedi)
		return { recipient: { tediId: tedi.userId }, label: personLabel(tedi) };
	if (!EMAIL_SHAPE.test(address)) return null;
	return { recipient: { email: address }, label: address };
}

export function getFailedInviteInputs(
	picked: readonly OsInviteSuggestion[],
	failures: InviteResult["failed"],
) {
	// A failed chosen person stays as a chip; a typed address stays in the field.
	const addresses = failures.map((failure) => failure.email);
	const failed = new Set(addresses.map((address) => address.toLowerCase()));
	const keptChips = picked.filter((person) =>
		failed.has(inviteAddress(person).toLowerCase()),
	);
	const chipEmails = new Set(
		keptChips.map((person) => inviteAddress(person).toLowerCase()),
	);
	const email = addresses
		.filter((address) => !chipEmails.has(address.toLowerCase()))
		.join(", ");
	return { keptChips, email };
}

export function resolveWorkspaceAccess(
	data: { role: OsCollaboratorRole; links: OsCollaboratorLink[] } | undefined,
	hasPublicLink: boolean,
	visibility: WorkspaceAccessProps["visibility"],
	organization: string,
) {
	const canManage = data?.role === "build";
	const roleOptions: OsCollaboratorRole[] = canManage
		? ["use", "build"]
		: ["use"];
	const links = data?.links ?? [];
	const newestLink = links[0] ?? null;
	const access: AccessChoice = hasPublicLink
		? "public"
		: newestLink
			? `link:${newestLink.role}`
			: "restricted";
	const accessLabel: Record<AccessChoice, string> = {
		restricted: restrictedAccessLabel(visibility, organization),
		"link:use": "Anyone with the link can use",
		"link:build": "Anyone with the link can build",
		public: "Anyone with the link can view, no sign-in",
	};
	return {
		access,
		accessLabel,
		canManage,
		isPrivate: visibility === "private",
		links,
		newestLink,
		roleOptions,
	};
}
