import {
	ImpactSentences,
	UndoNotice,
	useUndoOffer,
} from "./share-change-feedback";
import { InviteList } from "./share-invite-list";
import {
	effectiveShareRole,
	LimitAccessForm,
	limitRoleOptions,
	LinkCeiling,
	ROLE_LABEL,
	useCanLimitLinks,
} from "./share-limit-access";
import {
	InvitedRole,
	LinkForm,
	type LinkSettings,
	PermanentUrl,
	ReviewEntry,
	revisionModeLabel,
	ShareRow,
} from "./share-link-form";
import {
	impactNarrows,
	shareErrorText,
	shareExpiryLabel,
	type ShareImpact,
	shareImpactSentences,
	shareStatus,
} from "./share-status";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Radio } from "@/components/kumo/radio";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { osApi } from "@/lib/api";
import { osSharesQueryOptions } from "@/lib/query-options/workspaces";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { resolveOsTenant } from "@/shared/os-tenant";
import {
	Buildings,
	DotsThree,
	Eye,
	Globe,
	LinkSimple,
	Lock,
	PencilSimple,
	Prohibit,
	ShieldCheck,
} from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	type OsShareAccess,
	OsShareAccessSchema,
	type OsShareGuestRefusal,
	type OsShareLink,
	type OsShareResourceType,
	type OsShareRole,
} from "@tedix/api-contract/contracts/os-shares";
import { lazy, Suspense, useState } from "react";

declare const __LOCAL_DEMO_ENABLED__: boolean;

// The recipient's page shows this panel to people who manage the link, so it
// is loaded on demand to keep the two modules from importing each other.
const ShareLinkPage = lazy(() =>
	import("@/components/share-link-page").then((module) => ({
		default: module.ShareLinkPage,
	})),
);

export const RESOURCE_NOUN: Record<OsShareResourceType, string> = {
	output: "file",
	gadget: "app",
	workspace: "workspace",
};

/** A change to the main link the person asked for. */
type LinkChangeRequest = { shareId: string } & (
	| { kind: "access"; access: OsShareAccess; previous: OsShareAccess }
	| { kind: "off" }
	| { kind: "delete" }
);

/** That change with the server's preview, held until the person confirms. */
type PendingLinkChange = LinkChangeRequest & { impact: ShareImpact };

type ShareResource =
	| { outputId: string; currentRevisionId?: string | null }
	| {
			resourceType: "gadget" | "workspace";
			resourceId: string;
			currentRevisionId?: string | null;
	  };

export type ShareLinksPanelProps = ShareResource & {
	noun?: string;
	/** Opens the app's Review tab, where review rounds are sent. */
	onOpenReview?: () => void;
};

export function normalizeResource(props: ShareResource): {
	resourceType: OsShareResourceType;
	resourceId: string;
	currentRevisionId: string | null;
} {
	if ("outputId" in props) {
		return {
			resourceType: "output",
			resourceId: props.outputId,
			currentRevisionId: props.currentRevisionId ?? null,
		};
	}
	return {
		resourceType: props.resourceType,
		resourceId: props.resourceId,
		currentRevisionId: props.currentRevisionId ?? null,
	};
}

/** Why "Anyone with the link" will not open this app for people without a Tedix account. */
export function guestRefusalText(
	refusal: OsShareGuestRefusal,
	organization: string,
): string {
	if (refusal.reason === "not_runtime_app")
		return `People without a Tedix account can't open this app: it works through Tedix skills and connected accounts, so it needs a sign-in. Choose "People in ${organization}" to share it with your team.`;
	const slot = `"${refusal.slot ?? "a resource"}"`;
	const why =
		refusal.reason === "connection_grant"
			? `it can reach a connected account through ${slot}`
			: `${slot} is not a Tedix Output, or its Output holds data from connected accounts`;
	return `People without a Tedix account can't open this app through a link: ${why}, and Tedix can't check what they may see there. Invite them to the workspace instead, or remove that access from the app.`;
}

/**
 * What an "Anyone with the link" workspace link leaves out, in plain words,
 * or null when it shows everything.
 */
export function workspaceGuestLimitsText(limits: {
	hiddenFiles: number;
	appsNeedingSignIn: number;
}): string | null {
	const parts = [
		limits.hiddenFiles > 0
			? `${limits.hiddenFiles === 1 ? "1 file holds" : `${limits.hiddenFiles} files hold`} data from connected accounts, so it stays hidden`
			: null,
		limits.appsNeedingSignIn > 0
			? `${limits.appsNeedingSignIn === 1 ? "1 app needs" : `${limits.appsNeedingSignIn} apps need`} a sign-in, so people see its name but can't open it`
			: null,
	].filter(Boolean);
	if (parts.length === 0) return null;
	return `People without a Tedix account see this workspace's documents, sheets, slides and apps, read-only. Not everything: ${parts.join("; ")}.`;
}

type FormMode =
	| { kind: "closed" }
	| { kind: "create" }
	| { kind: "settings"; share: OsShareLink };

/** Changing a live link in place is for organization owners and admins. */
function useCanEditLinkSettings(): boolean {
	const permissions: readonly string[] =
		useOsOperationalContext().data?.authority.permissions ?? [];
	return (
		permissions.includes("os:admin") || permissions.includes("settings:manage")
	);
}

function accessLabel(access: OsShareAccess, organization: string): string {
	if (access === "anyone_with_link") return "Anyone with the link";
	if (access === "organization") return `People in ${organization}`;
	return "Only people you invite";
}

/** The one line under the dialog: what the chosen audience means. */
function accessHint(access: OsShareAccess, organization: string): string {
	if (access === "anyone_with_link")
		return "Anyone who has the address can open it, without signing in.";
	if (access === "organization")
		return `People in ${organization} open it after signing in with their ${organization} account.`;
	return "Only the people you add can open it, after signing in with that email address.";
}

const ACCESS_ICON: Record<OsShareAccess, typeof Globe> = {
	anyone_with_link: Globe,
	organization: Buildings,
	invited: Lock,
};

/**
 * The link to one app or file: its permanent address with Copy, who may
 * open it, the invite list when only invited people may, and Turn off. It
 * has no surface of its own, so it sits inside the workspace Share dialog
 * or inside ShareControls' own dialog.
 */
export function ShareLinksPanel(props: ShareLinksPanelProps) {
	const { resourceType, resourceId, currentRevisionId } =
		normalizeResource(props);
	const [formMode, setFormMode] = useState<FormMode>({ kind: "closed" });
	const [staged, setStaged] = useState<OsShareAccess | null>(null);
	const [confirmOff, setConfirmOff] = useState<{
		shareId: string;
		activeSessionCount: number;
	} | null>(null);
	/** A change to the main link, waiting for the person to confirm it. */
	const [pending, setPending] = useState<PendingLinkChange | null>(null);
	const [previewing, setPreviewing] = useState(false);
	const [limiting, setLimiting] = useState(false);
	const queryClient = useQueryClient();
	const sharesQuery = osSharesQueryOptions({ resourceType, resourceId });
	const shares = useQuery(sharesQuery);
	const invalidate = () =>
		queryClient.invalidateQueries({ queryKey: sharesQuery.queryKey });
	const undo = useUndoOffer(() => void invalidate());
	const organization =
		useOsOperationalContext().data?.organization?.name ?? "your organization";
	const canEditSettings = useCanEditLinkSettings();
	const canLimitAccess = useCanLimitLinks();
	// A turned-off link keeps its address, so it stays the resource's link.
	const listedLinks = (shares.data?.items ?? []).filter((share) =>
		["active", "off"].includes(shareStatus(share)),
	);
	const link = listedLinks[0] ?? null;
	const recipientAccounts = shares.data?.recipientAccounts;
	const guestRefusal = shares.data?.guestRefusal;
	const appRefusal =
		resourceType === "gadget" && guestRefusal?.reason !== "not_runtime_app"
			? guestRefusal
			: null;
	const linkOff = link !== null && shareStatus(link) === "off";
	const defaultRole: OsShareRole = resourceType === "output" ? "viewer" : "use";
	const noun = props.noun ?? RESOURCE_NOUN[resourceType];
	const cannotPinRevision =
		resourceType !== "workspace" && currentRevisionId === null;

	const createLink = useMutation({
		mutationFn: (settings: LinkSettings) => {
			const pinnedRevisionId =
				settings.revisionMode === "pinned" && resourceType !== "workspace"
					? currentRevisionId
					: null;
			return osApi.osShares.shares.create({
				resourceType,
				resourceId,
				role: settings.role,
				access,
				revisionMode: settings.revisionMode,
				...(pinnedRevisionId ? { pinnedRevisionId } : {}),
				...(settings.note.trim() ? { note: settings.note.trim() } : {}),
				...(settings.expiresAt
					? { expiresAt: settings.expiresAt.toISOString() }
					: {}),
			});
		},
		onSuccess: () => {
			setStaged(null);
			setFormMode({ kind: "closed" });
		},
		onSettled: () => void invalidate(),
	});
	// Choosing who can open an existing link changes it at once; the address
	// stays the same.
	const changeAccess = useMutation({
		mutationFn: (input: {
			shareId: string;
			access: OsShareAccess;
			/** Only invited people can edit, so another audience goes back to use. */
			endsEditing: boolean;
			/** What to offer Undo for, when the change took access away. */
			undo?: { previous: OsShareAccess; text: string };
		}) =>
			osApi.osShares.shares.update({
				shareId: input.shareId,
				access: input.access,
				...(input.endsEditing ? { role: "use" as const } : {}),
			}),
		onSuccess: (_result, input) => {
			setPending(null);
			const offer = input.undo;
			// Invited people stay on the link's list, so going back to the
			// earlier choice restores exactly who could open it.
			undo.show(
				offer
					? {
							text: offer.text,
							run: () =>
								osApi.osShares.shares.update({
									shareId: input.shareId,
									access: offer.previous,
									...(input.endsEditing ? { role: "edit" as const } : {}),
								}),
						}
					: null,
			);
		},
		onSettled: () => void invalidate(),
	});
	// Every change to who can open the link is put to the server first, so
	// the dialog can say who loses or gains access before anything changes.
	const previewChange = useMutation({
		mutationFn: async (
			change: LinkChangeRequest,
		): Promise<PendingLinkChange> => ({
			...change,
			impact: await osApi.osShares.shares.previewChange({
				shareId: change.shareId,
				change:
					change.kind === "access"
						? { kind: "access", access: change.access }
						: { kind: "off" },
			}),
		}),
		onSuccess: setPending,
	});
	// While a change is on its way, the choice already shows as made.
	const access: OsShareAccess =
		(link
			? ((changeAccess.isPending ? changeAccess.variables?.access : null) ??
				(pending?.kind === "access" ? pending.access : null) ??
				link.access)
			: staged) ?? "organization";
	const updateSettings = useMutation({
		mutationFn: (input: { share: OsShareLink; settings: LinkSettings }) => {
			const { role, note, expiresAt } = input.settings;
			return osApi.osShares.shares.update({
				shareId: input.share.id,
				...(role !== input.share.role ? { role } : {}),
				note: note.trim() || null,
				expiresAt: expiresAt ? expiresAt.toISOString() : null,
			});
		},
		onSuccess: () => setFormMode({ kind: "closed" }),
		onSettled: () => void invalidate(),
	});
	// What invited people may do. The server decides on every save whether a
	// person may edit; this only records the owner's choice on the link.
	const changeRole = useMutation({
		mutationFn: (input: { shareId: string; role: "use" | "edit" }) =>
			osApi.osShares.shares.update(input),
		onSettled: () => void invalidate(),
	});
	const previewRevoke = useMutation({
		mutationFn: (shareId: string) =>
			osApi.osShares.shares.previewRevoke({ shareId }),
		onSuccess: (result) =>
			setConfirmOff({
				shareId: result.share.id,
				activeSessionCount: result.activeSessionCount,
			}),
	});
	// Turning a link off keeps its address: the same id comes back on.
	const setDisabled = useMutation({
		mutationFn: (input: {
			shareId: string;
			disabled: boolean;
			/** Said beside Undo after the link was turned off. */
			undoText?: string;
		}) =>
			osApi.osShares.shares.setDisabled({
				shareId: input.shareId,
				disabled: input.disabled,
			}),
		onSuccess: (_result, input) => {
			setConfirmOff(null);
			setPending(null);
			setStaged(null);
			// The link keeps its address and invite list while off, so turning
			// it back on restores exactly who could open it.
			undo.show(
				input.disabled && input.undoText
					? {
							text: input.undoText,
							run: () =>
								osApi.osShares.shares.setDisabled({
									shareId: input.shareId,
									disabled: false,
								}),
						}
					: null,
			);
		},
		onSettled: () => void invalidate(),
	});
	// "Delete link" is the permanent one: it removes the row for good, so a
	// new link mints a new id — unlike turning the link off.
	const deleteLink = useMutation({
		mutationFn: (shareId: string) => osApi.osShares.shares.delete({ shareId }),
		onSuccess: () => {
			setConfirmOff(null);
			setPending(null);
			setStaged(null);
			undo.show(null);
		},
		onSettled: () => void invalidate(),
	});
	const busy =
		createLink.isPending ||
		changeAccess.isPending ||
		previewChange.isPending ||
		updateSettings.isPending ||
		previewRevoke.isPending ||
		setDisabled.isPending ||
		deleteLink.isPending;
	const localEvaluation =
		typeof window !== "undefined" &&
		__LOCAL_DEMO_ENABLED__ &&
		resolveOsTenant(window.location.hostname).kind === "local";
	const editing = formMode.kind === "settings" ? formMode.share : null;
	const error =
		createLink.error ??
		changeAccess.error ??
		changeRole.error ??
		updateSettings.error ??
		setDisabled.error ??
		deleteLink.error ??
		previewChange.error ??
		previewRevoke.error;
	const chooseAccess = (option: OsShareAccess) => {
		if (!link) setStaged(option);
		else if (option !== link.access)
			previewChange.mutate({
				kind: "access",
				shareId: link.id,
				access: option,
				previous: link.access,
			});
		else setPending(null);
	};
	const impactOptions = { noun, organization };
	const confirmPending = (change: PendingLinkChange) => {
		const narrows = impactNarrows(change.impact);
		const doneText = shareImpactSentences(change.impact, {
			...impactOptions,
			done: true,
		}).join(" ");
		if (change.kind === "access")
			changeAccess.mutate({
				shareId: change.shareId,
				access: change.access,
				endsEditing: link?.role === "edit" && change.access !== "invited",
				...(narrows
					? { undo: { previous: change.previous, text: doneText } }
					: {}),
			});
		else if (change.kind === "off")
			setDisabled.mutate({
				shareId: change.shareId,
				disabled: true,
				undoText: `Link turned off. ${doneText}`.trim(),
			});
		else deleteLink.mutate(change.shareId);
	};
	const rowProps = (share: OsShareLink) => ({
		share,
		onRevoke: (shareId: string) => previewRevoke.mutate(shareId),
		revoking: busy,
		confirmRevoke:
			confirmOff?.shareId === share.id
				? { activeSessionCount: confirmOff.activeSessionCount }
				: null,
		onConfirmRevoke: (shareId: string) =>
			setDisabled.mutate({ shareId, disabled: true }),
		onCancelRevoke: () => setConfirmOff(null),
		canLimitAccess,
	});

	return (
		<div className="grid gap-4" data-share-links>
			{localEvaluation && (
				<Surface
					className="m-0 px-3 py-2 text-kumo-subtle type-tedix-caption"
					render={<p />}
				>
					Links made here only work on this local copy of Tedix.
				</Surface>
			)}
			{recipientAccounts ? (
				<section className="grid gap-1" aria-label="Connected accounts">
					<Text as="h3" role="label" tone="strong" className="m-0">
						Connected accounts
					</Text>
					{recipientAccounts.length ? (
						<>
							<Text as="p" role="label" tone="secondary" className="m-0">
								People you share this app with need to connect their own
								accounts for these services.
							</Text>
							<ul className="m-0 pl-5 type-tedix-body">
								{recipientAccounts.map((name) => (
									<li key={name}>{name}</li>
								))}
							</ul>
						</>
					) : (
						<Text as="p" role="label" tone="secondary" className="m-0">
							People don't need to connect any accounts of their own.
						</Text>
					)}
				</section>
			) : null}
			{/* Only a link that needs no sign-in is affected: a colleague can
			    connect their own account, someone without one cannot. */}
			{appRefusal && access === "anyone_with_link" ? (
				<Alert variant="warning" data-guest-refusal={appRefusal.reason}>
					People who open this link without signing in can't use the app because{" "}
					{appRefusal.reason === "connection_grant"
						? "it needs access to accounts or services they can't use."
						: "they can't read the files it needs."}
				</Alert>
			) : null}
			<section className="grid gap-2" aria-label="Access" data-share-access>
				<Radio.Group<OsShareAccess>
					legend="Who can open it"
					appearance="card"
					value={access}
					onValueChange={chooseAccess}
					disabled={busy || !shares.isSuccess}
				>
					{OsShareAccessSchema.options.map((option) => {
						const Icon = ACCESS_ICON[option];
						return (
							<Radio.Item
								key={option}
								value={option}
								label={
									<span className="flex items-center gap-2">
										<Icon size={16} aria-hidden className="shrink-0" />
										{accessLabel(option, organization)}
									</span>
								}
							/>
						);
					})}
				</Radio.Group>
				{access === "anyone_with_link" && guestRefusal && !appRefusal ? (
					<Surface
						className="m-0 grid gap-2 px-3 py-2 text-kumo-subtle type-tedix-caption"
						data-guest-refusal={guestRefusal.reason}
					>
						<p className="m-0">
							{guestRefusalText(guestRefusal, organization)}
						</p>
						{guestRefusal.reason === "not_runtime_app" ? (
							<div>
								<Button
									size="sm"
									variant="secondary"
									disabled={busy || !shares.isSuccess}
									onClick={() => chooseAccess("organization")}
									data-guest-refusal-switch
								>
									<Buildings size={14} aria-hidden /> Use People in{" "}
									{organization}
								</Button>
							</div>
						) : null}
					</Surface>
				) : null}
				{access === "anyone_with_link" &&
				shares.data?.guestLimits &&
				workspaceGuestLimitsText(shares.data.guestLimits) ? (
					<Surface
						className="m-0 px-3 py-2 text-kumo-subtle type-tedix-caption"
						render={<p />}
						data-guest-limits
					>
						{workspaceGuestLimitsText(shares.data.guestLimits)}
					</Surface>
				) : null}
			</section>
			{link ? (
				<section
					className="grid gap-2"
					aria-label="Link"
					data-share-link-current
				>
					<div className="flex min-w-0 items-center gap-1">
						<div className="min-w-0 flex-1">
							<PermanentUrl url={link.url} off={linkOff} />
						</div>
						<DropdownMenu>
							<DropdownMenuTrigger
								render={
									<Button
										variant="ghost"
										size="icon-sm"
										aria-label="Link options"
										disabled={busy}
									/>
								}
							>
								<DotsThree size={16} weight="bold" />
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end">
								{canEditSettings ? (
									<DropdownMenuItem
										onClick={() =>
											setFormMode({ kind: "settings", share: link })
										}
									>
										<PencilSimple size={14} /> Edit settings
									</DropdownMenuItem>
								) : null}
								{canLimitAccess &&
								!linkOff &&
								limitRoleOptions(link).length > 1 ? (
									<DropdownMenuItem onClick={() => setLimiting(true)}>
										<ShieldCheck size={14} /> Limit access
									</DropdownMenuItem>
								) : null}
								{linkOff ? (
									<DropdownMenuItem
										onClick={() =>
											setDisabled.mutate({ shareId: link.id, disabled: false })
										}
									>
										<LinkSimple size={14} /> Turn on link
									</DropdownMenuItem>
								) : (
									<DropdownMenuItem
										onClick={() =>
											previewChange.mutate({ kind: "off", shareId: link.id })
										}
									>
										<Prohibit size={14} /> Turn off link
									</DropdownMenuItem>
								)}
								{canEditSettings ? (
									<DropdownMenuItem
										variant="destructive"
										onClick={() =>
											previewChange.mutate({
												kind: "delete",
												shareId: link.id,
											})
										}
									>
										<Prohibit size={14} /> Delete link
									</DropdownMenuItem>
								) : null}
							</DropdownMenuContent>
						</DropdownMenu>
					</div>
					<LinkCeiling share={link} />
					{limiting && canLimitAccess && !linkOff ? (
						<LimitAccessForm share={link} onDone={() => setLimiting(false)} />
					) : null}
					{linkOff ? null : (
						<div>
							<Button
								size="sm"
								variant="secondary"
								onClick={() => setPreviewing(true)}
								data-share-preview
							>
								<Eye size={14} aria-hidden /> Preview what people see
							</Button>
						</div>
					)}
					<Dialog open={previewing} onOpenChange={setPreviewing}>
						<DialogContent
							size="xl"
							className="sm:max-w-[min(96vw,80rem)]"
							data-share-preview-dialog
						>
							<DialogHeader>
								<DialogTitle>What people with this link see</DialogTitle>
								<Text as="p" role="label" tone="secondary" className="m-0">
									Opened with the link's access (
									{ROLE_LABEL[effectiveShareRole(link)]}), not your own.
								</Text>
							</DialogHeader>
							{previewing ? (
								<Suspense fallback={<LoadingArea label="Loading preview" />}>
									<ShareLinkPage id={link.publicId} preview />
								</Suspense>
							) : null}
						</DialogContent>
					</Dialog>
					{linkOff ? (
						<div className="flex flex-wrap items-center gap-2">
							<Button
								size="sm"
								variant="secondary"
								loading={setDisabled.isPending}
								disabled={busy}
								onClick={() =>
									setDisabled.mutate({ shareId: link.id, disabled: false })
								}
								data-share-turn-on
							>
								<LinkSimple size={14} /> Turn link back on
							</Button>
							<Text role="label" tone="secondary" className="m-0">
								{link.stoppedByPrivateWorkspace
									? `This link stopped working when the workspace became private. Turn it back on to share this ${noun} on its own; the address stays the same.`
									: "The link is off. The address is kept — turning it back on revives the same one."}
							</Text>
						</div>
					) : null}
				</section>
			) : shares.isSuccess && formMode.kind === "closed" ? (
				<div className="flex flex-wrap gap-2">
					<Button
						size="sm"
						loading={createLink.isPending}
						disabled={busy}
						onClick={() =>
							createLink.mutate({
								role: defaultRole,
								revisionMode: "living",
								note: "",
								expiresAt: null,
							})
						}
					>
						<LinkSimple size={14} /> Create link
					</Button>
					<Button
						size="sm"
						variant="ghost"
						disabled={busy}
						onClick={() => setFormMode({ kind: "create" })}
					>
						More options
					</Button>
				</div>
			) : null}
			{shares.isPending && (
				<LoadingArea className="h-10" size="base" label="Loading link" />
			)}
			{shares.isError && (
				<Text role="label" tone="error" className="m-0">
					{shareErrorText(shares.error, "Can't load the link right now.")}
				</Text>
			)}
			{link && pending?.shareId === link.id ? (
				<Alert variant="warning" data-share-pending={pending.kind}>
					<Prohibit aria-hidden />
					<AlertTitle>
						{pending.kind === "access"
							? `Change to “${accessLabel(pending.access, organization)}”?`
							: pending.kind === "off"
								? "Turn off this link?"
								: "Delete this link?"}
					</AlertTitle>
					<AlertDescription className="space-y-3">
						<ImpactSentences impact={pending.impact} {...impactOptions} />
						{pending.kind === "access" &&
						link.role === "edit" &&
						pending.access !== "invited" ? (
							<p className="m-0" data-share-ends-editing>
								Nobody will be able to edit through this link any more: only
								people you invite by email can edit.
							</p>
						) : null}
						<p className="m-0">
							{pending.kind === "delete"
								? "The address stops working for good and this can't be undone. A new link would get a new address."
								: pending.kind === "off"
									? "The link keeps its address, so you can turn it back on any time."
									: impactNarrows(pending.impact)
										? "You can undo this right after."
										: "The address stays the same."}
						</p>
						<div className="flex flex-wrap gap-2">
							<Button
								size="sm"
								variant={
									pending.kind === "access" && !impactNarrows(pending.impact)
										? "default"
										: "destructive"
								}
								loading={
									changeAccess.isPending ||
									setDisabled.isPending ||
									deleteLink.isPending
								}
								onClick={() => confirmPending(pending)}
								data-share-pending-confirm
							>
								{pending.kind === "access"
									? "Change access"
									: pending.kind === "off"
										? "Turn off link"
										: "Delete link"}
							</Button>
							<Button
								size="sm"
								variant="ghost"
								onClick={() => setPending(null)}
							>
								{pending.kind === "access" ? "Keep as it is" : "Keep link"}
							</Button>
						</div>
					</AlertDescription>
				</Alert>
			) : null}
			<UndoNotice undo={undo} />
			{link?.access === "invited" ? (
				<InviteList shareId={link.id} noun={noun} organization={organization} />
			) : null}
			{link?.access === "invited" &&
			resourceType === "gadget" &&
			(link.role === "use" || link.role === "edit") ? (
				<InvitedRole
					role={link.role}
					noun={noun}
					pending={changeRole.isPending}
					onChange={(role) => changeRole.mutate({ shareId: link.id, role })}
				/>
			) : null}
			{listedLinks.length > 1 ? (
				<section className="grid gap-1" aria-label="Other links">
					<Text as="h3" role="label" tone="strong" className="m-0">
						Other links
					</Text>
					<ul className="m-0 grid list-none divide-y divide-kumo-line p-0">
						{listedLinks.slice(1).map((share) => (
							<ShareRow key={share.id} {...rowProps(share)} />
						))}
					</ul>
				</section>
			) : null}
			{formMode.kind === "create" || editing ? (
				<LinkForm
					key={editing?.id ?? "create"}
					resourceType={resourceType}
					noun={noun}
					cannotPinRevision={cannotPinRevision}
					editing={editing}
					pending={editing ? updateSettings.isPending : createLink.isPending}
					initial={
						editing
							? {
									role: editing.role,
									revisionMode: editing.revisionMode,
									note: editing.note ?? "",
									expiresAt: editing.expiresAt
										? new Date(editing.expiresAt)
										: null,
								}
							: {
									role: defaultRole,
									revisionMode: "living",
									note: "",
									expiresAt: null,
								}
					}
					onSubmit={(settings) =>
						editing
							? updateSettings.mutate({ share: editing, settings })
							: createLink.mutate(settings)
					}
					onCancel={() => setFormMode({ kind: "closed" })}
				/>
			) : null}
			{error ? (
				<p className="m-0 text-kumo-danger type-tedix-caption" role="alert">
					{shareErrorText(error, "Couldn't change the link.")}
				</p>
			) : null}
			<Text role="label" tone="secondary" className="m-0" data-share-explainer>
				{accessHint(access, organization)}
				{link
					? ` ${ROLE_LABEL[effectiveShareRole(link)]} · ${revisionModeLabel(link.revisionMode).toLowerCase()} · ${shareExpiryLabel(link)}${link.note ? ` · ${link.note}` : ""}.`
					: ""}
			</Text>
			{resourceType === "gadget" && props.onOpenReview && (
				<ReviewEntry onOpen={props.onOpenReview} />
			)}
		</div>
	);
}
