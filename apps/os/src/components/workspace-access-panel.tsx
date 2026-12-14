import {
	DotsThree,
	Globe,
	LinkSimple,
	Lock,
	PencilSimple,
	Plugs,
	Prohibit,
	Robot,
	UsersThree,
} from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
	OsCollaborator,
	OsCollaboratorRole,
	OsCollaboratorTarget,
	OsInviteSuggestion,
} from "@tedix/api-contract/schemas/os-collaborators";
import {
	type ClipboardEvent,
	type FormEvent,
	useEffect,
	useRef,
	useState,
} from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Input } from "@/components/kumo/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import {
	LimitAccessForm,
	limitRoleOptions,
	LinkCeiling,
	useCanLimitLinks,
} from "@/components/share-limit-access";
import {
	FreshLink,
	LinkCopyStatus,
	PermanentUrl,
} from "@/components/share-link-form";
import { workspaceGuestLimitsText } from "@/components/share-links-panel";
import { shareStatus } from "@/components/share-status";
import {
	InvitePeopleField,
	useInviteSuggestions,
} from "@/components/workspace-invite-people";
import { useCopyText } from "@/hooks/use-copy-text";
import { osApi } from "@/lib/api";
import { formatNameList } from "@/lib/format";
import { osQueryKeys } from "@/lib/os-query-options";
import { operationalContextQueryOptions } from "@/lib/query-options/admin";
import {
	osSharesQueryOptions,
	workspaceCollaboratorsQueryOptions,
	workspacePresenceQueryOptions,
} from "@/lib/query-options/workspaces";
import { relativeTime } from "@/lib/time";
import {
	EveryoneRow,
	LinkSettingsForm,
	type PendingRemoval,
	PersonRow,
	RemovalConfirm,
	RoleSelect,
	ROW_CLASS,
	SectionHeading,
} from "./workspace-share-rows";
import {
	type ConnectedSource,
	connectedSourceDetail,
	errorText,
	inviteFailureText,
	knockOnText,
	parseInviteEmails,
	personLabel,
	restrictedAccessLabel,
	ROLE_LABEL,
	workspaceAddress,
	workspaceShareUrl,
} from "./workspace-share-text";

const ROLE_VERB: Record<OsCollaboratorRole, string> = {
	use: "use",
	build: "build",
};

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type InviteResult = {
	added: OsCollaborator[];
	failed: { email: string; message: string }[];
};

const HIGHLIGHT_MS = 3000;

/** Marks the Copy link button beside General access as the one just used. */
const OWN_LINK = "own";

/**
 * What General access can be set to. Workspace links need a Tedix sign-in
 * and join people at a role; the public link needs no account and shows the
 * apps only.
 */
type AccessChoice = "restricted" | "link:use" | "link:build" | "public";

type WorkspaceAccessProps = {
	workspaceId: string;
	visibility?: "org" | "private";
};

export function WorkspaceAccess(props: WorkspaceAccessProps) {
	const {
		sharing,
		publicShares,
		pending,
		remove,
		setPending,
		inviteSection,
		peopleSection,
		linkSection,
	} = useWorkspaceAccess(props);

	return (
		<>
			{sharing.isError ? (
				<LoadError
					title="Can't load sharing"
					error={sharing.error}
					onRetry={() => {
						void sharing.refetch();
					}}
					retrying={sharing.isFetching}
				/>
			) : null}

			<InviteSection {...inviteSection} />
			<PeopleSection {...peopleSection} />

			<ConnectedData sources={publicShares.data?.connectedData ?? []} />

			{pending ? (
				<RemovalConfirm
					pending={pending}
					busy={remove.isPending}
					error={remove.isError ? errorText(remove.error, "") : null}
					onToggleKeep={(userId) =>
						setPending((current) => {
							if (!current) return current;
							const keep = new Set(current.keep);
							if (keep.has(userId)) keep.delete(userId);
							else keep.add(userId);
							return { ...current, keep };
						})
					}
					onCancel={() => setPending(null)}
					onConfirm={() => remove.mutate(pending)}
				/>
			) : null}

			<LinkSection {...linkSection} />
		</>
	);
}

function useWorkspaceAccess(props: WorkspaceAccessProps) {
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
	const [highlighted, setHighlighted] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(
		() => () => {
			if (highlightTimer.current) clearTimeout(highlightTimer.current);
		},
		[],
	);
	const highlight = (ids: string[]) => {
		if (highlightTimer.current) clearTimeout(highlightTimer.current);
		setHighlighted(new Set(ids));
		highlightTimer.current = setTimeout(
			() => setHighlighted(new Set()),
			HIGHLIGHT_MS,
		);
	};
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
	const clearAccessNotice = () => {
		setInvited(null);
		setAccessNotice(null);
	};
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: osQueryKeys.collaborators() });
	const origin = typeof window === "undefined" ? "" : window.location.origin;

	// Chosen people first, then whatever was typed or pasted, each address once.
	const inviteEmails = parseInviteEmails(
		[
			...picked.map((person) =>
				person.principalKind === "tedi" ? person.userId : person.email,
			),
			email,
		].join(" "),
	);
	// One call per address, so one unknown address never blocks the others.
	const invite = useMutation({
		mutationFn: async (emails: string[]): Promise<InviteResult> => {
			const result: InviteResult = { added: [], failed: [] };
			for (const address of emails) {
				const tedi = picked.find(
					(person) =>
						person.principalKind === "tedi" && person.userId === address,
				);
				if (!tedi && !EMAIL_SHAPE.test(address)) {
					result.failed.push({
						email: address,
						message: `${address} doesn't look like an email address.`,
					});
					continue;
				}
				try {
					const { collaborator } = await osApi.osCollaborators.add({
						workspaceId,
						...(tedi ? { tediId: tedi.userId } : { email: address }),
						role: inviteRole,
					});
					result.added.push(collaborator);
				} catch (error) {
					result.failed.push({
						email: address,
						// A tedi is chosen by name; its id means nothing to a person.
						message: inviteFailureText(
							tedi ? personLabel(tedi) : address,
							error,
						),
					});
				}
			}
			return result;
		},
		onMutate: clearAccessNotice,
		onSuccess: (result) => {
			setInvited(result);
			// What failed stays to be corrected: a chosen person as their chip, a
			// typed address in the field.
			const failed = new Set(
				result.failed.map((failure) => failure.email.toLowerCase()),
			);
			const keptChips = picked.filter((person) =>
				failed.has(
					(person.principalKind === "tedi"
						? person.userId
						: person.email
					).toLowerCase(),
				),
			);
			const chipEmails = new Set(
				keptChips.map((person) =>
					(person.principalKind === "tedi"
						? person.userId
						: person.email
					).toLowerCase(),
				),
			);
			setPicked(keptChips);
			setEmail(
				result.failed
					.map((failure) => failure.email)
					.filter((address) => !chipEmails.has(address.toLowerCase()))
					.join(", "),
			);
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
			}
			setAccessNotice({ text });
			return refresh();
		},
	});

	// The no-sign-in link: anyone holding it can view the workspace's
	// documents, sheets, slides and apps, read-only, without a Tedix account.
	// Turning it off revokes every active public link.
	const publicQuery = osSharesQueryOptions({
		resourceType: "workspace",
		resourceId: workspaceId,
	});
	const publicShares = useQuery(publicQuery);
	const activePublic = (publicShares.data?.items ?? []).filter(
		(share) => shareStatus(share) === "active",
	);
	// The no-sign-in link has a permanent address, shown whenever it is on.
	const publicUrl = activePublic[0]?.url ?? null;
	// What that link leaves out: files with connected data, apps that need sign-in.
	const publicLimits = publicShares.data?.guestLimits
		? workspaceGuestLimitsText(publicShares.data.guestLimits)
		: null;
	const publicToggle = useMutation({
		mutationFn: async (on: boolean) => {
			if (on) {
				await osApi.osShares.shares.create({
					resourceType: "workspace",
					resourceId: workspaceId,
					role: "use",
					access: "anyone_with_link",
					revisionMode: "living",
				});
				return;
			}
			for (const share of activePublic)
				await osApi.osShares.shares.revoke({ shareId: share.id });
		},
		onMutate: clearAccessNotice,
		onSuccess: () => {
			setFreshUrl(null);
			void queryClient.invalidateQueries({ queryKey: publicQuery.queryKey });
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
	const canGrantBuild = data?.role === "build";
	const canManage = data?.role === "build";
	const links = data?.links ?? [];
	const newestLink = links[0] ?? null;
	const isPrivate = props.visibility === "private";
	// Only an organization workspace names the organization.
	const organization =
		useQuery({
			...operationalContextQueryOptions(),
			enabled: props.visibility === "org",
		}).data?.organization.name ?? "your organization";
	const access: AccessChoice =
		activePublic.length > 0
			? "public"
			: newestLink
				? `link:${newestLink.role}`
				: "restricted";
	const accessLabel: Record<AccessChoice, string> = {
		restricted: restrictedAccessLabel(props.visibility, organization),
		"link:use": "Anyone with the link can use",
		"link:build": "Anyone with the link can build",
		public: "Anyone with the link can view, no sign-in",
	};
	const busy =
		invite.isPending ||
		createLink.isPending ||
		publicToggle.isPending ||
		preview.isPending ||
		pending !== null ||
		remove.isPending ||
		setRole.isPending ||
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
	const roleOptions: OsCollaboratorRole[] = canGrantBuild
		? ["use", "build"]
		: ["use"];

	return {
		sharing,
		publicShares,
		pending,
		remove,
		setPending,
		inviteSection: {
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
		},
	};
}

function InviteSection({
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
	inviteEmails,
	busy,
	invited,
}: ReturnType<typeof useWorkspaceAccess>["inviteSection"]) {
	const added = invited?.added ?? [];
	const addedNames = formatNameList(added.map(personLabel));
	const addedTedis = added.filter(
		(person) => person.principalKind === "tedi",
	).length;

	return (
		<form className="grid gap-2" onSubmit={submitInvite}>
			<SectionHeading
				learnMore={{
					label: "About invites",
					text: "They sign in with their own Tedix account and use their own AI model and connected accounts, never yours. Tedix tells them in the browser if they turned notifications on, and the workspace shows as new under their Shared with you list. No email is sent, so you may still want to send them the link.",
				}}
			>
				Add people
			</SectionHeading>
			<div className="flex flex-col gap-2 sm:flex-row">
				<InvitePeopleField
					text={email}
					onTextChange={setEmail}
					picked={picked}
					onPickedChange={setPicked}
					people={suggestions.people}
					autoHighlight={suggestions.autoHighlight}
					disabled={invite.isPending}
					onPaste={pasteEmails}
				/>
				<div className="flex gap-2">
					<RoleSelect
						ariaLabel="Role for the invited person"
						value={inviteRole}
						options={roleOptions}
						onChange={setInviteRole}
					/>
					<Button
						type="submit"
						className="max-sm:flex-1 max-sm:justify-center"
						loading={invite.isPending}
						disabled={inviteEmails.length === 0 || busy}
					>
						{inviteEmails.length > 1
							? `Invite ${inviteEmails.length} people`
							: "Invite"}
					</Button>
				</div>
			</div>
			<div className="grid gap-2" aria-live="polite">
				{suggestions.noMatch ? (
					<Text
						role="label"
						tone="secondary"
						className="m-0"
						data-invite-no-match
					>
						No one in your organization matches. Type their full email address
						instead.
					</Text>
				) : null}
				{invited?.failed.length ? (
					<ul className="m-0 grid list-none gap-1 p-0" data-invite-failures>
						{invited.failed.map((failure) => (
							<Text
								as="li"
								key={failure.email}
								role="label"
								tone="error"
								className="m-0"
							>
								{failure.message}
							</Text>
						))}
					</ul>
				) : null}
				{added.length === 0 ? null : addedTedis === added.length ? (
					// A tedi gets no notice and opens no link: it has access now.
					<Text
						role="label"
						tone="secondary"
						className="m-0"
						data-invited-tedis
					>
						{`Added ${addedNames}. ${addedTedis === 1 ? "It has" : "They have"} access to this workspace now.`}
					</Text>
				) : (
					<div data-invited-link>
						<FreshLink
							title={`Added ${addedNames}. Tedix tells ${addedTedis ? "the people" : "them"}; you can also send this link`}
							url={workspaceAddress(origin, workspaceId)}
						/>
					</div>
				)}
			</div>
		</form>
	);
}

function PeopleSection({
	visibility,
	data,
	you,
	organization,
	highlighted,
	roleOptions,
	busy,
	setRole,
	preview,
	accessNotice,
}: ReturnType<typeof useWorkspaceAccess>["peopleSection"]) {
	return (
		<section className="grid gap-1" aria-label="People with access">
			<SectionHeading>People with access</SectionHeading>
			<ul className="m-0 grid list-none p-0">
				<PersonRow
					name={data?.ownerName ?? "Owner"}
					you={
						Boolean(data?.isOwner && you) &&
						you?.displayName === data?.ownerName
					}
					trailing={<Badge variant="secondary">Owner</Badge>}
				/>
				{visibility === "org" ? (
					<EveryoneRow organization={organization} />
				) : null}
				{data?.collaborators.map((person) => (
					<PersonRow
						key={person.userId}
						name={personLabel(person)}
						icon={
							person.principalKind === "tedi" ? (
								<Robot size={16} aria-label="Tedi" />
							) : undefined
						}
						you={person.userId === you?.userId}
						highlighted={highlighted.has(person.userId)}
						detail={[
							person.principalKind === "tedi" ? "Tedi" : null,
							person.name && person.email ? person.email : null,
							person.addedBy.length
								? `added by ${person.addedBy.join(", ")}`
								: null,
						]
							.filter(Boolean)
							.join(" · ")}
						data-collaborator={person.userId}
						trailing={
							<>
								{person.canChangeRole ? (
									<RoleSelect
										ariaLabel={`Role for ${personLabel(person)}`}
										value={person.role}
										options={roleOptions}
										disabled={busy}
										onChange={(role) =>
											role !== person.role && setRole.mutate({ person, role })
										}
									/>
								) : (
									<Text as="span" role="label" tone="secondary">
										{ROLE_LABEL[person.role]}
									</Text>
								)}
								{person.canRemove ? (
									<DropdownMenu>
										<DropdownMenuTrigger
											render={
												<Button
													size="icon-sm"
													variant="ghost"
													aria-label={`Options for ${personLabel(person)}`}
													disabled={busy}
												/>
											}
										>
											<DotsThree size={16} weight="bold" />
										</DropdownMenuTrigger>
										<DropdownMenuContent align="end">
											<DropdownMenuItem
												variant="destructive"
												onClick={() =>
													preview.mutate({
														target: { kind: "user", userId: person.userId },
														label: personLabel(person),
														tedi: person.principalKind === "tedi",
													})
												}
											>
												<Prohibit size={14} /> Remove {personLabel(person)}
											</DropdownMenuItem>
										</DropdownMenuContent>
									</DropdownMenu>
								) : null}
							</>
						}
					/>
				))}
			</ul>
			{accessNotice ? (
				<Text
					role="label"
					tone={accessNotice.error ? "error" : "secondary"}
					className="m-0"
					aria-live="polite"
				>
					{accessNotice.text}
				</Text>
			) : null}
		</section>
	);
}

/**
 * The connected data this workspace's files and apps draw on, shown before
 * anyone is invited so the person sharing knows what comes with it.
 */
function ConnectedData(props: { sources: readonly ConnectedSource[] }) {
	if (props.sources.length === 0) return null;
	return (
		<section
			className="grid gap-1 border-kumo-line border-t pt-4"
			aria-label="Connected data in this workspace"
			data-connected-data
		>
			<SectionHeading
				learnMore={{
					label: "About connected data",
					text: "Tedix checks this each time someone opens a file. A file made from a shared organization account opens for people in your organization while that account stays connected. A file made from one person's own account opens for that person only.",
				}}
			>
				Connected data in this workspace
			</SectionHeading>
			<Text role="label" tone="secondary" className="m-0">
				Files and apps here draw on these. People in your organization you
				invite can see files made from a shared organization account. Files made
				from one person's own account open for that person only.
			</Text>
			<ul className="m-0 grid list-none p-0">
				{props.sources.map((source) => (
					<PersonRow
						key={source.id}
						name={source.name ?? "A source no longer in this workspace"}
						detail={connectedSourceDetail(source)}
						icon={<Plugs size={12} />}
						trailing={null}
					/>
				))}
			</ul>
		</section>
	);
}

function LinkSection({
	visibility,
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
}: ReturnType<typeof useWorkspaceAccess>["linkSection"]) {
	return (
		<section
			className="grid gap-2 border-kumo-line border-t pt-4"
			aria-label="General access"
			data-general-access
		>
			<SectionHeading
				learnMore={{
					label: "About links",
					text: "A link with sign-in adds people at that role once they open it. The no-sign-in link shows the documents, sheets, slides and apps, read-only, never how they are built. Copy link gives you your own link for this workspace every time, with a fresh address; addresses you copied before keep working. A named link is a separate one for a group you may want to turn off on its own.",
				}}
			>
				General access
			</SectionHeading>
			<div className="flex flex-wrap items-center gap-2">
				{access !== "restricted" ? (
					<Globe size={16} className="shrink-0 text-kumo-subtle" />
				) : visibility === "org" ? (
					<UsersThree size={16} className="shrink-0 text-kumo-subtle" />
				) : (
					<Lock size={16} className="shrink-0 text-kumo-subtle" />
				)}
				<Select
					value={access}
					onValueChange={(value) => chooseAccess(value as AccessChoice)}
				>
					<SelectTrigger
						aria-label="General access"
						className="min-w-0 flex-1"
						disabled={busy || !data || !canManage}
					>
						<SelectValue>{accessLabel[access]}</SelectValue>
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="restricted">{accessLabel.restricted}</SelectItem>
						{roleOptions.map((role) => (
							<SelectItem key={role} value={`link:${role}`}>
								Anyone with the link can {ROLE_VERB[role]}
							</SelectItem>
						))}
						{isPrivate ? null : (
							<SelectItem value="public">{accessLabel.public}</SelectItem>
						)}
					</SelectContent>
				</Select>
				{newestLink && !freshUrl && !stagedRole && access !== "public" ? (
					<Button
						variant="secondary"
						size="sm"
						loading={copyOwnLink.isPending}
						disabled={copyOwnLink.isPending}
						onClick={() => copyOwnLink.mutate(newestLink.role)}
					>
						<LinkSimple size={14} />{" "}
						{copiedLinkId === OWN_LINK && linkCopy.state === "copied"
							? "Copied"
							: "Copy link"}
					</Button>
				) : null}
			</div>
			{visibility === "org" ? (
				<Text
					as="p"
					role="label"
					tone="secondary"
					className="m-0"
					data-organization-access
				>
					Everyone in {organization} can build here without a link. Links and
					invites are for people outside {organization}.
				</Text>
			) : null}
			{stagedRole ? (
				<Surface
					render={<form />}
					className="grid gap-2 p-3"
					data-new-link
					onSubmit={(event) => {
						event.preventDefault();
						createLink.mutate({ role: stagedRole, label: linkName });
					}}
				>
					<Text as="span" role="label" tone="strong" className="m-0">
						Name this link
					</Text>
					<div className="flex flex-col gap-2 sm:flex-row">
						<Input
							aria-label="Name this link"
							autoFocus
							maxLength={120}
							placeholder="For example: Reviewers"
							value={linkName}
							onChange={(event) => setLinkName(event.target.value)}
							className="min-w-0 flex-1"
						/>
						{roleOptions.length > 1 ? (
							<RoleSelect
								ariaLabel="Role for people with this link"
								value={stagedRole}
								options={roleOptions}
								onChange={setStagedRole}
							/>
						) : null}
					</div>
					<Text role="label" tone="secondary" className="m-0">
						A named link is separate from your own link, so you can turn it off
						later without affecting anyone else.
					</Text>
					<div className="flex flex-wrap gap-2">
						<Button
							type="submit"
							size="sm"
							loading={createLink.isPending}
							disabled={!linkName.trim()}
						>
							<LinkSimple size={14} /> Create link
						</Button>
						<Button
							type="button"
							size="sm"
							variant="ghost"
							disabled={createLink.isPending}
							onClick={() => {
								setStagedRole(null);
								setLinkName("");
							}}
						>
							Cancel
						</Button>
					</div>
				</Surface>
			) : data && canManage ? (
				<div>
					<Button
						size="sm"
						variant="ghost"
						disabled={busy}
						data-add-named-link
						onClick={() => {
							createLink.reset();
							setFreshUrl(null);
							setStagedRole(newestLink?.role ?? "use");
						}}
					>
						<LinkSimple size={14} /> New named link
					</Button>
				</div>
			) : null}
			<LinkCopyStatus state={linkCopy.state} showCopied />
			{freshUrl ? (
				<div data-fresh-link>
					<FreshLink
						url={freshUrl}
						note="Anyone who opens it and signs in joins at this role. Copy link in the list below makes a fresh address for it later."
						onDismiss={() => setFreshUrl(null)}
					/>
				</div>
			) : null}
			{access === "public" && publicUrl ? (
				<div data-public-url>
					<PermanentUrl url={publicUrl} />
				</div>
			) : null}
			{access === "public" && activePublic[0] ? (
				<>
					<LinkCeiling share={activePublic[0]} />
					{canLimitLinks && limitRoleOptions(activePublic[0]).length > 1 ? (
						limitingPublic ? (
							<LimitAccessForm
								share={activePublic[0]}
								onDone={() => setLimitingPublic(false)}
							/>
						) : (
							<div>
								<Button
									size="sm"
									variant="secondary"
									onClick={() => setLimitingPublic(true)}
									data-public-limit
								>
									Limit access
								</Button>
							</div>
						)
					) : null}
				</>
			) : null}
			{access === "public" && publicLimits ? (
				<Text
					as="p"
					role="label"
					tone="secondary"
					className="m-0"
					data-guest-limits
				>
					{publicLimits}
				</Text>
			) : null}
			{links.length > 0 ? (
				<ul className="m-0 grid list-none p-0" data-share-link-list>
					{links.map((link) => (
						<li
							key={link.id}
							className={`grid gap-2 ${ROW_CLASS}${highlighted.has(link.id) ? " bg-kumo-tint" : ""}`}
							data-share-link={link.id}
							data-highlighted={highlighted.has(link.id) || undefined}
						>
							<div className="flex min-h-10 items-center gap-2">
								<LinkSimple size={14} className="shrink-0 text-kumo-subtle" />
								<span className="grid min-w-0 flex-1">
									<Text as="span" role="body" className="truncate">
										{link.label ??
											(link.createdBy.userId === you?.userId
												? "Your link"
												: "Link with sign-in")}
									</Text>
									<Text
										as="span"
										role="label"
										tone="secondary"
										className="truncate"
									>
										{[
											ROLE_LABEL[link.role],
											`made by ${personLabel(link.createdBy)}`,
											relativeTime(link.createdAt),
										]
											.filter(Boolean)
											.join(" · ")}
									</Text>
								</span>
								<DropdownMenu>
									<DropdownMenuTrigger
										render={
											<Button
												size="icon-sm"
												variant="ghost"
												aria-label={`Options for ${link.label ?? "link"}`}
												disabled={busy || copyLink.isPending}
											/>
										}
									>
										<DotsThree size={16} weight="bold" />
									</DropdownMenuTrigger>
									<DropdownMenuContent align="end">
										<DropdownMenuItem onClick={() => copyLink.mutate(link.id)}>
											<LinkSimple size={14} /> Copy link
										</DropdownMenuItem>
										{link.canEdit ? (
											<DropdownMenuItem
												onClick={() => {
													updateLink.reset();
													setEditingLinkId(link.id);
												}}
											>
												<PencilSimple size={14} /> Edit settings
											</DropdownMenuItem>
										) : null}
										{link.canRevoke ? (
											<DropdownMenuItem
												variant="destructive"
												onClick={() =>
													preview.mutate({
														target: { kind: "link", linkId: link.id },
														label: link.label ?? "this link",
													})
												}
											>
												<Prohibit size={14} /> Turn off
											</DropdownMenuItem>
										) : null}
									</DropdownMenuContent>
								</DropdownMenu>
							</div>
							{editingLinkId === link.id ? (
								<LinkSettingsForm
									link={link}
									roleOptions={roleOptions}
									pending={updateLink.isPending}
									error={
										updateLink.isError
											? errorText(updateLink.error, "Couldn't save the link.")
											: null
									}
									onSave={(settings) =>
										updateLink.mutate({ linkId: link.id, ...settings })
									}
									onCancel={() => setEditingLinkId(null)}
								/>
							) : null}
						</li>
					))}
				</ul>
			) : null}
			{copyOwnLink.isError ? (
				<Text role="label" tone="error" className="m-0" aria-live="polite">
					{errorText(copyOwnLink.error, "Couldn't get the link. Try again.")}
				</Text>
			) : createLink.isError || publicToggle.isError ? (
				<Text role="label" tone="error" className="m-0" aria-live="polite">
					{errorText(
						createLink.error ?? publicToggle.error,
						"Couldn't change the link.",
					)}
				</Text>
			) : copyLink.isError ? (
				<Text role="label" tone="error" className="m-0" aria-live="polite">
					{errorText(copyLink.error, "Couldn't get the link. Try again.")}
				</Text>
			) : null}
		</section>
	);
}
