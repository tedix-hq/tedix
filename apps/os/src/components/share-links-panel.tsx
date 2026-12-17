import { UndoNotice } from "./share-change-feedback";
import { InviteList } from "./share-invite-list";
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
} from "./share-link-create";
import { InvitedRole, ReviewEntry, revisionModeLabel } from "./share-link-form";
import {
	accessHint,
	normalizeResource,
	RESOURCE_NOUN,
	type ShareResource,
	useCanEditLinkSettings,
} from "./share-link-labels";
import { CurrentShareLink, OtherShareLinks } from "./share-link-list";
import {
	ShareLinkConfirmation,
	useShareLinkSettings,
} from "./share-link-settings";
import { shareErrorText, shareExpiryLabel, shareStatus } from "./share-status";
import { Alert } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { osSharesQueryOptions } from "@/lib/query-options/workspaces";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { resolveOsTenant } from "@/shared/os-tenant";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type {
	OsShareLink,
	OsShareRole,
} from "@tedix/api-contract/contracts/os-shares";
import { useState } from "react";

declare const __LOCAL_DEMO_ENABLED__: boolean;

export type ShareLinksPanelProps = ShareResource & {
	noun?: string;
	/** Opens the app's Review tab, where review rounds are sent. */
	onOpenReview?: () => void;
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
	const { resourceType, resourceId, currentRevisionId } =
		normalizeResource(props);
	const [formMode, setFormMode] = useState<FormMode>({ kind: "closed" });
	const queryClient = useQueryClient();
	const sharesQuery = osSharesQueryOptions({ resourceType, resourceId });
	const shares = useQuery(sharesQuery);
	// With no cached data, refetching switches an errored query back to pending.
	const showLoadError =
		shares.isError ||
		(shares.isPending && shares.isFetching && shares.errorUpdatedAt > 0);
	const invalidate = () =>
		queryClient.invalidateQueries({ queryKey: sharesQuery.queryKey });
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
	const defaultRole: OsShareRole = resourceType === "output" ? "viewer" : "use";
	const noun = props.noun ?? RESOURCE_NOUN[resourceType];
	const cannotPinRevision =
		resourceType !== "workspace" && currentRevisionId === null;

	const closeForm = () => setFormMode({ kind: "closed" });
	const settings = useShareLinkSettings({
		link,
		noun,
		organization,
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
		access,
		invalidate,
		onCreated: () => {
			settings.setStaged(null);
			closeForm();
		},
	});
	const busy = createLink.isPending || settings.busy;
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

			<ShareLinkAudience
				access={access}
				organization={organization}
				chooseAccess={settings.chooseAccess}
				disabled={busy || !shares.isSuccess}
				guestRefusal={guestRefusal}
				appRefusal={appRefusal}
				guestLimits={shares.data?.guestLimits}
			/>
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
			{!link && shares.isSuccess && formMode.kind === "closed" ? (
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
						Retry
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

			<OtherShareLinks
				listedLinks={listedLinks}
				busy={busy}
				canLimitAccess={canLimitAccess}
				previewRevoke={previewRevoke}
				confirmOff={settings.confirmOff}
				setDisabled={setDisabled}
				setConfirmOff={settings.setConfirmOff}
			/>
			{formMode.kind === "create" || editing ? (
				<ShareLinkOptionsForm
					key={editing?.id ?? "create"}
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
					onCancel={closeForm}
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
