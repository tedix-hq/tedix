import { germanCopy } from "@/shared/os-copy-de";
import { UndoNotice } from "./share-change-feedback";
import { FileInviteForm, InviteList } from "./share-invite-list";
import {
	effectiveShareRole,
	ROLE_LABEL,
	useCanLimitLinks,
} from "./share-limit-access";
import {
	ShareLinkAudience,
	ShareLinkCreateActions,
	ShareLinkOptionsForm,
	useCreateShareLink,
	useShareFile,
} from "./share-link-create";
import { InvitedRole, ReviewEntry, revisionModeLabel } from "./share-link-form";
import {
	accessHint,
	accessLabel,
	hasPerPersonFileRoles,
	normalizeResource,
	RESOURCE_NOUN,
	type ShareResource,
	useCanEditLinkSettings,
} from "./share-link-labels";
import { CurrentShareLink, OtherShareLinks } from "./share-link-list";
import { ShareLinkOpens } from "./share-link-opens";
import {
	ShareLinkConfirmation,
	useShareLinkSettings,
} from "./share-link-settings";
import { shareErrorText, shareExpiryLabel, shareStatus } from "./share-status";
import { Alert } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { osQuery } from "@/lib/os-query-options";
import { osSharesQueryOptions } from "@/lib/query-options/workspaces";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { resolveOsTenant } from "@/shared/os-tenant";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type {
	OsShareLink,
	OsShareRole,
} from "@tedix/api-contract/schemas/os-share-links";
import { type ReactNode, useState } from "react";

declare const __LOCAL_DEMO_ENABLED__: boolean;

export type ShareLinksPanelProps = ShareResource & {
	noun?: string;
	/** Opens the app's Review tab, where review rounds are sent. */
	onOpenReview?: () => void;
	/**
	 * Who can open it now, shown before the link's settings. It holds the list
	 * of invited people, so each person is listed once.
	 */
	whoHasAccess?: (invitedPeople: ReactNode) => ReactNode;
};

type FormMode =
	| { kind: "closed" }
	| { kind: "create" }
	| { kind: "settings"; share: OsShareLink };

/**
 * The link to one app or file: its permanent address with Copy, who may
 * open it, the invite list when only invited people may, and Turn off. It
 * has no surface of its own, so it sits inside the workspace Share dialog
 * or inside ShareControls' own dialog.
 */
export function ShareLinksPanel(props: ShareLinksPanelProps) {
	const { resourceType, resourceId, currentRevisionId, folderPath } =
		normalizeResource(props);
	const [formMode, setFormMode] = useState<FormMode>({ kind: "closed" });
	const queryClient = useQueryClient();
	const sharesQuery = osSharesQueryOptions({ resourceType, resourceId });
	const shares = useQuery(sharesQuery);
	// With no cached data, refetching switches an errored query back to pending.
	const showLoadError =
		shares.isError ||
		(shares.isPending && shares.isFetching && shares.errorUpdatedAt > 0);
	const invalidate = async () => {
		await queryClient.invalidateQueries({ queryKey: sharesQuery.queryKey });
		if (resourceType === "output")
			await queryClient.invalidateQueries({
				queryKey: osQuery.osWorkspaces.outputs.library.key(),
			});
	};
	const organization =
		useOsOperationalContext().data?.organization?.name ?? "your organization";
	const canEditSettings = useCanEditLinkSettings();
	const canLimitAccess = useCanLimitLinks();
	// A turned-off link keeps its address, so it stays the resource's link.
	const listedLinks = (shares.data?.items ?? []).filter(
		(share) =>
			share.folderPath === folderPath &&
			["active", "off"].includes(shareStatus(share)),
	);
	const link =
		listedLinks.find(
			(share) => share.resourceType !== "gadget" || share.role !== "viewer",
		) ?? null;
	const linkIsOff = link && shareStatus(link) === "off";
	const perPersonFileRoles = link !== null && hasPerPersonFileRoles(link);
	const recipientAccounts = shares.data?.recipientAccounts;
	const guestRefusal = shares.data?.guestRefusal;
	const appRefusal =
		resourceType === "gadget" && guestRefusal?.reason !== "not_runtime_app"
			? guestRefusal
			: null;
	const defaultRole: OsShareRole =
		resourceType === "output" || resourceType === "folder" ? "viewer" : "use";
	const noun = props.noun ?? RESOURCE_NOUN[resourceType];
	const cannotPinRevision =
		resourceType !== "workspace" && currentRevisionId === null;

	const closeForm = () => setFormMode({ kind: "closed" });
	const settings = useShareLinkSettings({
		link,
		noun,
		organization,
		defaultAccess: resourceType === "folder" ? "invited" : "organization",
		invalidate,
		closeForm,
	});
	const {
		access,
		changeAccess,
		changeRole,
		updateSettings,
		setDisabled,
		deleteLink,
		previewChange,
		previewRevoke,
		pending,
	} = settings;
	const createLink = useCreateShareLink({
		resourceType,
		resourceId,
		currentRevisionId,
		folderPath,
		access,
		invalidate,
		onCreated: () => {
			settings.setStaged(null);
			closeForm();
		},
	});
	const shareFile = useShareFile(resourceId, link?.id, invalidate);
	const busy = createLink.isPending || settings.busy || shareFile.isPending;
	const directInvite =
		resourceType === "output" && (!link || (perPersonFileRoles && !linkIsOff));
	const localEvaluation =
		typeof window !== "undefined" &&
		__LOCAL_DEMO_ENABLED__ &&
		resolveOsTenant(window.location.hostname).kind === "local";
	const editing = formMode.kind === "settings" ? formMode.share : null;
	const publicFile =
		resourceType === "output" &&
		(editing?.access ?? access) === "anyone_with_link";
	// A public file link is made with its end date and password in view.
	const askUpFront =
		!link && publicFile && shares.isSuccess && formMode.kind === "closed";
	const error =
		createLink.error ??
		changeAccess.error ??
		changeRole.error ??
		updateSettings.error ??
		setDisabled.error ??
		deleteLink.error ??
		previewChange.error ??
		previewRevoke.error;
	const invitedPeople =
		link?.access === "invited" ? (
			<InviteList
				hideForm={directInvite}
				shareId={link.id}
				noun={noun}
				organization={organization}
				fileRoles={perPersonFileRoles}
				onChanged={shareFile.reset}
			/>
		) : null;
	// People on a link that is off have no access through it.
	const listedAbove = Boolean(props.whoHasAccess) && directInvite;
	return (
		<div className="grid gap-4" data-share-links>
			{"outputId" in props && props.outputKind === "sheet" && (
				<Text as="p" role="label" tone="secondary" className="m-0">
					{germanCopy(
						"Sharing includes every sheet tab. Keep private information in a separate file with restricted access.",
						"Die Freigabe umfasst alle Tabellenblätter. Speichere private Informationen in einer separaten Datei mit beschränktem Zugriff.",
					)}
				</Text>
			)}
			{shares.isSuccess && directInvite && formMode.kind === "closed" && (
				<FileInviteForm
					key={resourceId}
					outputId={resourceId}
					share={shareFile}
					disabled={busy || !!pending}
				/>
			)}
			{props.whoHasAccess?.(listedAbove ? invitedPeople : null)}
			{shares.isSuccess && (
				<div className="grid gap-1" aria-live="polite">
					<Text as="h3" role="label" tone="strong" className="m-0">
						{link
							? linkIsOff
								? germanCopy("Link is off", "Link ist deaktiviert")
								: germanCopy("Current link access", "Aktueller Linkzugriff")
							: germanCopy("No link yet", "Noch kein Link")}
					</Text>
					{link && !linkIsOff && (
						<>
							<Text as="p" role="body" className="m-0 wrap-anywhere">
								{accessLabel(link.access, organization)}
								{!perPersonFileRoles &&
									` · ${ROLE_LABEL[effectiveShareRole(link)]}`}
							</Text>
							<Text as="p" role="caption" tone="secondary" className="m-0">
								{revisionModeLabel(link.revisionMode)}
								{link.expiresAt && ` · ${shareExpiryLabel(link)}`}
								{link.hasPassword && ` · ${germanCopy("Password", "Passwort")}`}
							</Text>
						</>
					)}
				</div>
			)}
			<CurrentShareLink
				link={link}
				canEditSettings={canEditSettings}
				canLimitAccess={canLimitAccess}
				busy={busy}
				noun={noun}
				setDisabled={setDisabled}
				previewChange={previewChange}
				onEditSettings={(share) => setFormMode({ kind: "settings", share })}
			/>
			{/* The invite list says who opened an invited link. */}
			{link && link.access !== "invited" ? (
				<ShareLinkOpens key={`${link.id}:${link.access}`} shareId={link.id} />
			) : null}
			{Boolean(recipientAccounts?.length) && (
				<section
					className="grid gap-1"
					aria-label={germanCopy("Connected accounts", "Verbundene Konten")}
				>
					<Text
						as="p"
						role="label"
						tone="secondary"
						className="m-0 wrap-anywhere"
					>
						People using this app need to connect their own accounts:{" "}
						{recipientAccounts?.join(", ")}.
					</Text>
				</section>
			)}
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

			{shares.isSuccess && (
				<div className="grid gap-1">
					{resourceType === "folder" ? null : (
						<ShareLinkAudience
							access={access}
							organization={organization}
							chooseAccess={settings.chooseAccess}
							disabled={busy}
							guestRefusal={guestRefusal}
							appRefusal={appRefusal}
							guestLimits={shares.data.guestLimits}
						/>
					)}
					<Text
						as="p"
						role="label"
						tone="secondary"
						className="m-0 wrap-anywhere"
						data-share-explainer
					>
						{resourceType === "folder"
							? germanCopy(
									"Only people you add can open this folder, to read its files. That includes files you put in it later. They see nothing else of the workspace.",
									"Nur Personen, die du hinzufügst, können diesen Ordner öffnen und seine Dateien lesen, auch später hinzugefügte. Sonst sehen sie nichts vom Arbeitsbereich.",
								)
							: accessHint(
									access,
									organization,
									shares.data.publicFileSenderName,
								)}
						{resourceType === "output" &&
							access === "organization" &&
							germanCopy(
								" The link can give them access to this file even if they can’t open its workspace.",
								" Über den Link können sie diese Datei auch öffnen, wenn sie keinen Zugriff auf den Arbeitsbereich haben.",
							)}
						{resourceType === "gadget" &&
							access !== "invited" &&
							(link?.role ?? defaultRole) !== "viewer" &&
							germanCopy(
								" They can use the app, and what they add or change in it is saved.",
								" Sie können die App nutzen, und was sie darin hinzufügen oder ändern, wird gespeichert.",
							)}
						{resourceType === "output" &&
							access === "anyone_with_link" &&
							(link?.revisionMode === "living" ||
								(!link && formMode.kind === "closed")) &&
							germanCopy(
								" This link shows the latest saved version. Send guests a message when they need to know about a change.",
								" Dieser Link zeigt die zuletzt gespeicherte Version. Schreib deinen Gästen, wenn sie von einer Änderung erfahren sollen.",
							)}
						{resourceType !== "folder" &&
							!link &&
							germanCopy(
								" Nothing changes until you create the link.",
								" Erst wenn du den Link erstellst, ändert sich etwas.",
							)}
					</Text>
				</div>
			)}
			{!link &&
			!publicFile &&
			shares.isSuccess &&
			formMode.kind === "closed" ? (
				<ShareLinkCreateActions
					busy={busy}
					pending={createLink.isPending}
					defaultRole={defaultRole}
					onCreate={createLink.mutate}
					onMoreOptions={() => setFormMode({ kind: "create" })}
				/>
			) : null}
			{shares.isPending && !showLoadError && (
				<LoadingArea className="h-10" size="base" label="Loading link" />
			)}
			{showLoadError && (
				<div className="flex items-center gap-2">
					<Text role="label" tone="error" className="m-0">
						{shareErrorText(shares.error, "Can't load the link right now.")}
					</Text>
					<Button
						type="button"
						size="sm"
						variant="ghost"
						disabled={shares.isFetching}
						onClick={() => void shares.refetch()}
					>
						{germanCopy("Try again", "Erneut versuchen")}
					</Button>
				</div>
			)}
			{link && pending?.shareId === link.id ? (
				<ShareLinkConfirmation
					link={link}
					pending={pending}
					noun={noun}
					organization={organization}
					loading={
						changeAccess.isPending ||
						setDisabled.isPending ||
						deleteLink.isPending
					}
					confirmPending={settings.confirmPending}
					onCancel={() => settings.setPending(null)}
				/>
			) : null}
			<UndoNotice undo={settings.undo} />
			{listedAbove ? null : invitedPeople}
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

			<OtherShareLinks
				links={listedLinks.filter((share) => share.id !== link?.id)}
				busy={busy}
				canLimitAccess={canLimitAccess}
				previewRevoke={previewRevoke}
				confirmOff={settings.confirmOff}
				setDisabled={setDisabled}
				setConfirmOff={settings.setConfirmOff}
			/>
			{formMode.kind === "create" || editing || askUpFront ? (
				<ShareLinkOptionsForm
					key={editing?.id ?? (publicFile ? "public" : "create")}
					publicFile={publicFile}
					resourceType={resourceType}
					noun={noun}
					cannotPinRevision={cannotPinRevision}
					editing={editing}
					pending={editing ? updateSettings.isPending : createLink.isPending}

					defaultRole={defaultRole}
					onSubmit={(settings) =>
						editing
							? updateSettings.mutate({ share: editing, settings })
							: createLink.mutate(settings)
					}
					onCancel={askUpFront ? undefined : closeForm}
				/>
			) : null}
			{error ? (
				<p className="m-0 text-kumo-danger type-tedix-caption" role="alert">
					{shareErrorText(error, "Couldn't change the link.")}
				</p>
			) : null}
			{link?.note && (
				<Collapsible>
					<CollapsibleDefaultTrigger>Link note</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<Text as="p" role="body" tone="secondary" className="wrap-anywhere">
							{link.note}
						</Text>
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
			{localEvaluation && (
				<Text as="p" role="caption" tone="secondary" className="m-0">
					Links made here only work on this local copy of Tedix.
				</Text>
			)}
			{resourceType === "gadget" && props.onOpenReview && (
				<ReviewEntry onOpen={props.onOpenReview} />
			)}
		</div>
	);
}
