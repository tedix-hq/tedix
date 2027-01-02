import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
	OsCollaborator,
	OsCollaboratorRole,
	OsCollaboratorTarget,
	OsInviteSuggestion,
} from "@tedix/api-contract/schemas/os-collaborators";
import { type ClipboardEvent, type FormEvent, useState } from "react";
import { useUndoOffer } from "@/components/share-change-feedback";
import { useCanLimitLinks } from "@/components/share-limit-access";
import {
	type AccessChoice,
	type InviteResult,
	OWN_LINK,
	type WorkspaceAccessProps,
} from "@/components/workspace-access-types";
import { useInviteSuggestions } from "@/components/workspace-invite-people";
import type { PendingRemoval } from "@/components/workspace-share-rows";
import {
	errorText,
	inviteFailureText,
	knockOnText,
	parseInviteEmails,
	personLabel,
	workspaceShareUrl,
} from "@/components/workspace-share-text";
import { useCopyText } from "@/hooks/use-copy-text";
import { useHighlightedIds } from "@/hooks/use-highlighted-ids";
import { useWorkspacePublicLink } from "@/hooks/use-workspace-public-link";
import { osApi } from "@/lib/api";
import { osQueryKeys } from "@/lib/os-query-options";
import { operationalContextQueryOptions } from "@/lib/query-options/admin";
import {
	workspaceCollaboratorsQueryOptions,
	workspacePresenceQueryOptions,
} from "@/lib/query-options/workspaces";
import {
	collectInviteAddresses,
	getFailedInviteInputs,
	resolveInviteTarget,
	resolveWorkspaceAccess,
} from "./workspace-access-state";

export function useWorkspaceAccess(props: WorkspaceAccessProps) {
	const { workspaceId } = props;
	const queryClient = useQueryClient();
	const sharing = useQuery(workspaceCollaboratorsQueryOptions(workspaceId));
	const [email, setEmail] = useState("");
	/** People chosen from the suggestions, shown as chips until invited. */
	const [picked, setPicked] = useState<OsInviteSuggestion[]>([]);
	const [inviteRole, setInviteRole] = useState<OsCollaboratorRole>("use");
	const [freshUrl, setFreshUrl] = useState<string | null>(null);
	const [copiedLinkId, setCopiedLinkId] = useState<string | null>(null);
	const linkCopy = useCopyText();
	const [invited, setInvited] = useState<InviteResult | null>(null);
	/** The role of a named link being set up; null while that form is closed. */
	const [stagedRole, setStagedRole] = useState<OsCollaboratorRole | null>(null);
	const [linkName, setLinkName] = useState("");
	const { highlighted, highlight } = useHighlightedIds();
	const presence = useQuery(workspacePresenceQueryOptions(workspaceId));
	const you = presence.data;
	const [pending, setPending] = useState<PendingRemoval | null>(null);
	const [editingLinkId, setEditingLinkId] = useState<string | null>(null);
	const [limitingPublic, setLimitingPublic] = useState(false);
	const canLimitLinks = useCanLimitLinks();
	const [accessNotice, setAccessNotice] = useState<{
		text: string;
		error?: boolean;
	} | null>(null);
	const undoRemoval = useUndoOffer(() => void refresh());
	const clearAccessNotice = () => {
		undoRemoval.show(null);
		setInvited(null);
		setAccessNotice(null);
	};
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: osQueryKeys.collaborators() });
	const origin = typeof window === "undefined" ? "" : window.location.origin;

	const { publicShares, activePublic, publicUrl, publicLimits, publicToggle } =
		useWorkspacePublicLink(workspaceId, {
			onMutate: clearAccessNotice,
			onEnabledChange: () => setFreshUrl(null),
		});

	const { inherited, inviteEmails } = collectInviteAddresses(
		picked,
		email,
		props.visibility,
	);
	// One call per address, so one unknown address never blocks the others.
	const invite = useMutation({
		mutationFn: async (emails: string[]): Promise<InviteResult> => {
			const result: InviteResult = { added: [], failed: [] };
			for (const address of emails) {
				const target = resolveInviteTarget(picked, address);
				if (!target) {
					result.failed.push({
						email: address,
						message: `${address} doesn't look like an email address.`,
					});
					continue;
				}
				try {
					const { collaborator } = await osApi.osCollaborators.add({
						workspaceId,
						...target.recipient,
						role: inviteRole,
					});
					result.added.push(collaborator);
				} catch (error) {
					result.failed.push({
						email: address,
						message: inviteFailureText(target.label, error),
					});
				}
			}
			return result;
		},
		onMutate: clearAccessNotice,
		onSuccess: (result) => {
			setInvited(result);
			const { keptChips, email } = getFailedInviteInputs(picked, result.failed);
			setPicked(keptChips);
			setEmail(email);
			if (result.added.length > 0) {
				highlight(result.added.map((person) => person.userId));
				void refresh();
			}
		},
	});
	// Without a name this is the person's own link for the workspace: the
	// server hands back the same link every time, so nobody piles up links.
	const createLink = useMutation({
		mutationFn: async (input: { role: OsCollaboratorRole; label: string }) => {
			// A sign-in link replaces the no-sign-in one; invited people keep theirs.
			if (activePublic.length > 0) await publicToggle.mutateAsync(false);
			return osApi.osCollaborators.createLink({
				workspaceId,
				role: input.role,
				...(input.label.trim() ? { label: input.label.trim() } : {}),
			});
		},
		onMutate: clearAccessNotice,
		onSuccess: (result) => {
			setStagedRole(null);
			setLinkName("");
			setFreshUrl(workspaceShareUrl(origin, workspaceId, result.key));
			highlight([result.link.id]);
			void refresh();
		},
	});
	const setRole = useMutation({
		mutationFn: (input: { person: OsCollaborator; role: OsCollaboratorRole }) =>
			osApi.osCollaborators.setRole({
				workspaceId,
				userId: input.person.userId,
				role: input.role,
			}),
		onMutate: clearAccessNotice,
		onSuccess: ({ affected }, { person }) => {
			setAccessNotice({
				text: [
					`Updated permission for ${personLabel(person)}.`,
					knockOnText(affected, person.userId),
				]
					.filter(Boolean)
					.join(" "),
			});
		},
		onError: (error) =>
			setAccessNotice({
				text: errorText(error, "Couldn't change that role."),
				error: true,
			}),
		onSettled: refresh,
	});
	const updateLink = useMutation({
		mutationFn: (input: {
			linkId: string;
			label: string;
			role: OsCollaboratorRole;
		}) =>
			osApi.osCollaborators.updateLink({
				workspaceId,
				linkId: input.linkId,
				role: input.role,
				label: input.label.trim() || null,
			}),
		onMutate: clearAccessNotice,
		onSuccess: (result) => {
			setEditingLinkId(null);
			const detail = knockOnText(result.affected);
			if (detail) setAccessNotice({ text: detail });
		},
		onSettled: () => void refresh(),
	});
	const copyLink = useMutation({
		mutationFn: async (linkId: string) => {
			const { key } = await osApi.osCollaborators.copyLink({
				workspaceId,
				linkId,
			});
			return { linkId, url: workspaceShareUrl(origin, workspaceId, key) };
		},
		onSuccess: async ({ linkId, url }) => {
			setCopiedLinkId(linkId);
			// When the browser refuses, the address is shown to copy by hand.
			if (!(await linkCopy.copy(url))) setFreshUrl(url);
		},
	});
	const copyOwnLink = useMutation({
		mutationFn: (role: OsCollaboratorRole) =>
			osApi.osCollaborators.createLink({ workspaceId, role }),
		onSuccess: async ({ link, key }) => {
			setCopiedLinkId(OWN_LINK);
			highlight([link.id]);
			void refresh();
			const url = workspaceShareUrl(origin, workspaceId, key);
			// When the browser refuses, the address is shown to copy by hand.
			if (!(await linkCopy.copy(url))) setFreshUrl(url);
		},
	});
	const preview = useMutation({
		mutationFn: async (input: {
			target: OsCollaboratorTarget;
			label: string;
			tedi?: boolean;
		}) => {
			const { affected } = await osApi.osCollaborators.previewRemove({
				workspaceId,
				target: input.target,
			});
			return { ...input, affected };
		},
		onMutate: () => {
			clearAccessNotice();
			remove.reset();
		},
		onSuccess: (result) => setPending({ ...result, keep: new Set() }),
		onError: (error) =>
			setAccessNotice({
				text: errorText(error, "Couldn't check who would be affected."),
				error: true,
			}),
	});
	const remove = useMutation({
		mutationFn: (removal: PendingRemoval) =>
			osApi.osCollaborators.remove({
				workspaceId,
				target: removal.target,
				keepUserIds: [...removal.keep],
			}),
		onSuccess: ({ affected }, { label, target }) => {
			setPending(null);
			let text = `Turned off ${label}.`;
			if (target.kind === "user") {
				const removed = affected.some(
					(entry) => entry.userId === target.userId && entry.newRole === null,
				);
				text = removed
					? `Removed ${label}.`
					: `Removed access you gave ${label}.`;
				// Inviting them again gives back the same access, unless others
				// lost theirs too.
				const person = data?.collaborators.find(
					(entry) => entry.userId === target.userId,
				);
				if (removed && affected.length === 1 && person) {
					const recipient =
						person.principalKind === "tedi"
							? { tediId: person.userId }
							: person.email
								? { email: person.email }
								: null;
					if (recipient) {
						undoRemoval.show({
							text,
							run: () =>
								osApi.osCollaborators.add({
									workspaceId,
									...recipient,
									role: person.role,
								}),
						});
						return refresh();
					}
				}
			}
			setAccessNotice({ text });
			return refresh();
		},
	});

	const submitInvite = (event: FormEvent) => {
		event.preventDefault();
		if (inviteEmails.length > 0 && !busy) invite.mutate(inviteEmails);
	};
	// A single-line field drops line breaks, so a pasted column of addresses
	// would run together; keep them apart.
	const pasteEmails = (event: ClipboardEvent<HTMLElement>) => {
		const text = event.clipboardData.getData("text");
		if (!/[\r\n]/.test(text)) return;
		event.preventDefault();
		const field = event.target as HTMLInputElement;
		const start = field.selectionStart ?? email.length;
		const end = field.selectionEnd ?? email.length;
		setEmail(
			email.slice(0, start) +
				parseInviteEmails(text).join(", ") +
				email.slice(end),
		);
	};
	const data = sharing.data;
	// Never suggest someone already chosen or already in the workspace.
	const suggestions = useInviteSuggestions(
		email,
		new Set([
			...picked.map((person) => person.userId),
			...(data?.collaborators ?? []).map((person) => person.userId),
		]),
	);
	const context = useQuery({
		...operationalContextQueryOptions(),
		enabled: props.visibility === "org" || Boolean(data?.isOwner),
	}).data;
	// The server decides who may: the member who created it, or its owner.
	const setVisibility = useMutation({
		mutationFn: (visibility: "org" | "private") =>
			osApi.osWorkspaces.workspaces.update({ workspaceId, visibility }),
		onMutate: clearAccessNotice,
		onSuccess: () =>
			Promise.all([
				queryClient.invalidateQueries({ queryKey: osQueryKeys.workspaces() }),
				refresh(),
			]),
	});
	// Only an organization workspace names the organization.
	const organization =
		(props.visibility === "org" ? context?.organization.name : null) ??
		"your organization";
	const {
		access,
		accessLabel,
		canManage,
		isPrivate,
		links,
		newestLink,
		roleOptions,
	} = resolveWorkspaceAccess(
		data,
		activePublic.length > 0,
		props.visibility,
		organization,
	);
	const busy =
		invite.isPending ||
		createLink.isPending ||
		publicToggle.isPending ||
		preview.isPending ||
		pending !== null ||
		remove.isPending ||
		setRole.isPending ||
		setVisibility.isPending ||
		updateLink.isPending;
	const chooseAccess = (choice: AccessChoice) => {
		setStagedRole(null);
		setLinkName("");
		if (choice === access) return;
		if (choice === "restricted") {
			if (activePublic.length > 0) publicToggle.mutate(false);
			else if (newestLink)
				preview.mutate({
					target: { kind: "link", linkId: newestLink.id },
					label: newestLink.label ?? "this link",
				});
			return;
		}
		if (choice === "public") {
			publicToggle.mutate(true);
			return;
		}
		setFreshUrl(null);
		createLink.mutate({
			role: choice === "link:build" ? "build" : "use",
			label: "",
		});
	};

	return {
		sharing,
		publicShares,
		pending,
		remove,
		setPending,
		inviteSection: {
			sources: publicShares.isError
				? undefined
				: publicShares.data?.connectedData,
			workspaceId,
			origin,
			submitInvite,
			email,
			setEmail,
			picked,
			setPicked,
			suggestions,
			invite,
			pasteEmails,
			inviteRole,
			roleOptions,
			setInviteRole,
			inherited,
			inviteEmails,
			busy,
			invited,
		},
		peopleSection: {
			visibility: props.visibility,
			data,
			you,
			organization,
			highlighted,
			roleOptions,
			busy,
			setRole,
			preview,
			accessNotice,
			undoRemoval,
		},
		linkSection: {
			visibility: props.visibility,
			organization,
			access,
			chooseAccess,
			busy,
			data,
			canManage,
			accessLabel,
			roleOptions,
			isPrivate,
			newestLink,
			freshUrl,
			stagedRole,
			copyOwnLink,
			copiedLinkId,
			linkCopy,
			linkName,
			createLink,
			setLinkName,
			setStagedRole,
			setFreshUrl,
			publicUrl,
			activePublic,
			canLimitLinks,
			limitingPublic,
			setLimitingPublic,
			publicLimits,
			links,
			highlighted,
			you,
			copyLink,
			updateLink,
			setEditingLinkId,
			preview,
			editingLinkId,
			publicToggle,
			setVisibility,
			everyone: context?.organization.name ?? "your organization",
		},
	};
}
