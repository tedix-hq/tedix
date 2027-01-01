import {
	accessLabel,
	guestRefusalText,
	workspaceGuestLimitsText,
} from "./share-link-labels";
import {
	LinkForm,
	type LinkSettings,
	thirtyDaysAhead,
} from "./share-link-form";
import { Button } from "@/components/kumo/button";
import { Radio } from "@/components/kumo/radio";
import { Surface } from "@/components/kumo/surface";
import { osApi } from "@/lib/api";
import { Buildings, Globe, LinkSimple, Lock } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { shareInviteesQueryOptions } from "@/lib/query-options/workspaces";
import { z } from "zod";
import { germanCopy } from "@/shared/os-copy-de";
import {
	type OsShareAccess,
	type OsShareFileRole,
	OsShareAccessSchema,
	type OsShareLink,
	type OsShareResourceType,
	type OsShareRole,
} from "@tedix/api-contract/schemas/os-share-links";
import type { OsShareGuestRefusal } from "@tedix/api-contract/schemas/os-share-open";

const ACCESS_ICON: Record<OsShareAccess, typeof Globe> = {
	anyone_with_link: Globe,
	organization: Buildings,
	invited: Lock,
};

export function useShareFile(
	outputId: string,
	shareId: string | undefined,
	invalidate: () => Promise<void>,
) {
	const client = useQueryClient();
	return useMutation({
		mutationFn: async ({
			person,
			fileRole,
			selected,
			note,
		}: {
			person: string;
			fileRole: OsShareFileRole;
			selected: boolean;
			note: string;
		}) => {
			const shares = osApi.osShares.shares;
			const target = { resourceType: "output" as const, resourceId: outputId };
			if (selected || !person.includes("@") || fileRole !== "view") {
				return shares.people.add({
					...target,
					person,
					fileRole,
					...(note && { note }),
				});
			}
			// Outside addresses need an invite-only link. Validate before creating it.
			if (!z.email().max(320).safeParse(person).success)
				throw new Error("Enter a complete email address.");
			const id =
				shareId ??
				(
					await shares.create({
						...target,
						access: "invited",
						role: "viewer",
						revisionMode: "living",
					})
				).share.id;
			await shares.invitees.add({
				shareId: id,
				email: person,
				...(note && { note }),
			});
			return { status: "added" as const, shareId: id };
		},
		onSettled: async (result) => {
			if (result?.status === "which_person") return;
			await Promise.all([
				invalidate(),
				result &&
					client.invalidateQueries({
						queryKey: shareInviteesQueryOptions(result.shareId).queryKey,
					}),
			]);
		},
	});
}

export function useCreateShareLink({
	resourceType,
	resourceId,
	currentRevisionId,
	folderPath,
	access,
	onCreated,
	invalidate,
}: {
	resourceType: OsShareResourceType;
	resourceId: string;
	currentRevisionId: string | null;
	folderPath?: string;
	access: OsShareAccess;
	onCreated: () => void;
	invalidate: () => void;
}) {
	return useMutation({
		mutationFn: (settings: LinkSettings) => {
			const pinnedRevisionId =
				settings.revisionMode === "pinned" && resourceType !== "workspace"
					? currentRevisionId
					: null;
			const input = {
				resourceType,
				resourceId,
				folderPath,
				role: settings.role,
				access,
				revisionMode: settings.revisionMode,
				...(pinnedRevisionId ? { pinnedRevisionId } : {}),
				...(settings.note.trim() ? { note: settings.note.trim() } : {}),
				...(settings.expiresAt
					? { expiresAt: settings.expiresAt.toISOString() }
					: {}),
			};
			return settings.password
				? osApi.osShares.shares.createProtected({
						...input,
						password: settings.password,
					})
				: osApi.osShares.shares.create(input);
		},
		onSuccess: onCreated,
		onSettled: () => void invalidate(),
	});
}

export function ShareLinkAudience({
	access,
	organization,
	chooseAccess,
	disabled,
	guestRefusal,
	appRefusal,
	guestLimits,
}: {
	access: OsShareAccess;
	organization: string;
	chooseAccess: (option: OsShareAccess) => void;
	disabled: boolean;
	guestRefusal: OsShareGuestRefusal | null | undefined;
	appRefusal: OsShareGuestRefusal | null | undefined;
	guestLimits:
		| Parameters<typeof workspaceGuestLimitsText>[0]
		| null
		| undefined;
}) {
	return (
		<section
			className="grid gap-2"
			aria-label={germanCopy("Access", "Zugriff")}
			data-share-access
		>
			<Radio.Group<OsShareAccess>
				legend={germanCopy("Who can open the link", "Wer den Link öffnen kann")}
				value={access}
				onValueChange={chooseAccess}
				disabled={disabled}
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
									<span className="wrap-anywhere">
										{accessLabel(option, organization)}
									</span>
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
					<p className="m-0">{guestRefusalText(guestRefusal, organization)}</p>
					{guestRefusal.reason === "not_runtime_app" ? (
						<div>
							<Button
								size="sm"
								variant="secondary"
								disabled={disabled}
								onClick={() => chooseAccess("organization")}
								data-guest-refusal-switch
							>
								<Buildings size={14} aria-hidden /> Use People in {organization}
							</Button>
						</div>
					) : null}
				</Surface>
			) : null}
			{access === "anyone_with_link" &&
			guestLimits &&
			workspaceGuestLimitsText(guestLimits) ? (
				<Surface
					className="m-0 px-3 py-2 text-kumo-subtle type-tedix-caption"
					render={<p />}
					data-guest-limits
				>
					{workspaceGuestLimitsText(guestLimits)}
				</Surface>
			) : null}
		</section>
	);
}

export function ShareLinkCreateActions({
	busy,
	pending,
	defaultRole,
	onCreate,
	onMoreOptions,
}: {
	busy: boolean;
	pending: boolean;
	defaultRole: OsShareRole;
	onCreate: (settings: LinkSettings) => void;
	onMoreOptions: () => void;
}) {
	return (
		<div className="flex flex-wrap gap-2">
			<Button
				size="sm"
				loading={pending}
				disabled={busy}
				onClick={() =>
					onCreate({
						role: defaultRole,
						revisionMode: "living",
						note: "",
						expiresAt: null,
					})
				}
			>
				<LinkSimple size={14} /> {germanCopy("Create link", "Link erstellen")}
			</Button>
			<Button size="sm" variant="ghost" disabled={busy} onClick={onMoreOptions}>
				{germanCopy("More options", "Weitere Optionen")}
			</Button>
		</div>
	);
}

export function ShareLinkOptionsForm({
	resourceType,
	noun,
	cannotPinRevision,
	editing,
	pending,
	defaultRole,
	publicFile,
	onSubmit,
	onCancel,
}: {
	resourceType: OsShareResourceType;
	noun: string;
	cannotPinRevision: boolean;
	editing: OsShareLink | null;
	pending: boolean;
	defaultRole: OsShareRole;
	publicFile: boolean;
	onSubmit: (settings: LinkSettings) => void;
	onCancel?: () => void;
}) {
	return (
		<LinkForm
			resourceType={resourceType}
			noun={noun}
			cannotPinRevision={cannotPinRevision}
			publicFile={publicFile}
			editing={editing}
			pending={pending}
			initial={
				editing
					? {
							role: editing.role,
							revisionMode: editing.revisionMode,
							note: editing.note ?? "",
							expiresAt: editing.expiresAt ? new Date(editing.expiresAt) : null,
						}
					: {
							role: defaultRole,
							revisionMode: "living",
							note: "",
							expiresAt: publicFile ? thirtyDaysAhead() : null,
						}
			}
			onSubmit={onSubmit}
			onCancel={onCancel}
		/>
	);
}
