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
	type ConnectedSource,
	parseInviteEmails,
	personLabel,
	restrictedAccessLabel,
} from "@/components/workspace-share-text";
import { formatNameList } from "@/lib/format";
import { sourceLabel } from "@/lib/workspace-sources";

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

// Only picked directory entries establish membership. Never infer it from
// an email domain or request another person's private account inventory.
export function inviteSourceWarnings(
	picked: readonly OsInviteSuggestion[],
	addresses: readonly string[],
	sources: readonly ConnectedSource[] | undefined,
) {
	const members: string[] = [],
		agents: string[] = [],
		unknown: string[] = [];
	for (const address of addresses) {
		const person = picked.find(
			(p) => inviteAddress(p).toLowerCase() === address.toLowerCase(),
		);
		if (person)
			(person.principalKind === "tedi" ? agents : members).push(
				personLabel(person),
			);
		else if (EMAIL_SHAPE.test(address)) unknown.push(address);
	}
	if (!members.length && !agents.length && !unknown.length) return [];
	if (!sources)
		return [
			"Connected data hasn’t been checked yet. Some files or apps may be unavailable.",
		];
	const warnings: string[] = [];
	const names = (rows: ConnectedSource[]) =>
		formatNameList([
			...new Set(rows.map((s) => s.name ?? sourceLabel(s.providerId))),
		]);
	const personal = sources.filter((s) => s.personal);
	const shared = sources.filter((s) => !s.personal && s.name !== null);
	const removed = sources.filter((s) => s.name === null);
	if (personal.length)
		warnings.push(
			`Personal sources (${names(personal)}) stay private. Only the account owner can open files made from them. Apps may ask for a separate connection.`,
		);
	if (removed.length)
		warnings.push(
			`No longer connected: ${names(removed)}. Files and apps that rely on these sources may be unavailable.`,
		);
	if (shared.length && members.length)
		warnings.push(
			`${formatNameList(members)}: organization access applies to ${names(shared)}. Files also using personal data stay restricted.`,
		);
	if (shared.length && unknown.length)
		warnings.push(
			`${formatNameList(unknown)}: membership hasn’t been verified. Guests don’t get access to ${names(shared)} through this invite.`,
		);
	if (sources.length && agents.length)
		warnings.push(
			`${formatNameList(agents)}: inviting an agent doesn’t grant account permissions. Check its allowed connections before assigning work.`,
		);
	return warnings;
}
