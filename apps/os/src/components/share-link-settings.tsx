import { accessLabel } from "./share-link-labels";
import { ImpactSentences, useUndoOffer } from "./share-change-feedback";
import type { LinkSettings } from "./share-link-form";
import {
	impactNarrows,
	type ShareImpact,
	shareImpactSentences,
} from "./share-status";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { osApi } from "@/lib/api";
import { Prohibit } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import type {
	OsShareAccess,
	OsShareLink,
} from "@tedix/api-contract/schemas/os-share-links";
import { useEffect, useRef, useState } from "react";

type LinkChangeRequest = { shareId: string } & (
	| { kind: "access"; access: OsShareAccess; previous: OsShareAccess }
	| { kind: "off" }
	| { kind: "delete" }
);

/** That change with the server's preview, held until the person confirms. */
type PendingLinkChange = LinkChangeRequest & { impact: ShareImpact };

export function useShareLinkSettings({
	link,
	noun,
	organization,
	defaultAccess,
	invalidate,
	closeForm,
}: {
	link: OsShareLink | null;
	noun: string;
	organization: string;
	/** Who a new link is for until the person chooses. */
	defaultAccess: OsShareAccess;
	invalidate: () => void;
	closeForm: () => void;
}) {
	const [staged, setStaged] = useState<OsShareAccess | null>(null);
	const [confirmOff, setConfirmOff] = useState<{
		shareId: string;
		activeSessionCount: number;
	} | null>(null);
	/** A change to the main link, waiting for the person to confirm it. */
	const [pending, setPending] = useState<PendingLinkChange | null>(null);
	const undo = useUndoOffer(() => void invalidate());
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
			: staged) ?? defaultAccess;
	const updateSettings = useMutation({
		mutationFn: async (input: {
			share: OsShareLink;
			settings: LinkSettings;
		}) => {
			const { role, note, expiresAt, password } = input.settings;
			// The password first: if it is refused, nothing else has changed.
			if (password !== undefined)
				await osApi.osShares.shares.setPassword({
					shareId: input.share.id,
					password,
				});
			return osApi.osShares.shares.update({
				shareId: input.share.id,
				...(role !== input.share.role ? { role } : {}),
				note: note.trim() || null,
				expiresAt: expiresAt ? expiresAt.toISOString() : null,
			});
		},
		onSuccess: closeForm,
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
	return {
		access,
		busy:
			changeAccess.isPending ||
			previewChange.isPending ||
			updateSettings.isPending ||
			previewRevoke.isPending ||
			setDisabled.isPending ||
			deleteLink.isPending,
		changeAccess,
		changeRole,
		updateSettings,
		setDisabled,
		deleteLink,
		previewChange,
		previewRevoke,
		chooseAccess,
		pending,
		setPending,
		confirmPending,
		setStaged,
		confirmOff,
		setConfirmOff,
		undo,
	};
}

export function ShareLinkConfirmation({
	link,
	pending,
	noun,
	organization,
	loading,
	confirmPending,
	onCancel,
}: {
	link: OsShareLink;
	pending: PendingLinkChange;
	noun: string;
	organization: string;
	loading: boolean;
	confirmPending: (change: PendingLinkChange) => void;
	onCancel: () => void;
}) {
	const impactOptions = { noun, organization };
	// The menu that asked is above; on a phone the question would open unseen
	// below the visible part of the dialog.
	const question = useRef<HTMLDivElement>(null);
	useEffect(() => {
		question.current?.scrollIntoView?.({ block: "nearest" });
	}, [pending]);
	return (
		<div ref={question}>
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
							loading={loading}
							onClick={() => confirmPending(pending)}
							data-share-pending-confirm
						>
							{pending.kind === "access"
								? "Change access"
								: pending.kind === "off"
									? "Turn off link"
									: "Delete link"}
						</Button>
						<Button size="sm" variant="ghost" onClick={onCancel}>
							{pending.kind === "access" ? "Keep as it is" : "Keep link"}
						</Button>
					</div>
				</AlertDescription>
			</Alert>
		</div>
	);
}
