import {
	effectiveShareRole,
	LimitAccessForm,
	limitRoleOptions,
	LinkCeiling,
	ROLE_LABEL,
} from "./share-limit-access";
import { PermanentUrl, ShareRow } from "./share-link-form";
import { hasPerPersonFileRoles } from "./share-link-labels";
import type { useShareLinkSettings } from "./share-link-settings";
import { germanNoun } from "./workspace-item-access";
import { shareStatus } from "./share-status";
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
import { Text } from "@/components/kumo/text";
import { germanCopy } from "@/shared/os-copy-de";
import { LoadingArea } from "@/components/loading-area";
import {
	DotsThree,
	Eye,
	LinkSimple,
	PencilSimple,
	Prohibit,
	ShieldCheck,
} from "@phosphor-icons/react";
import type { OsShareLink } from "@tedix/api-contract/schemas/os-share-links";
import { lazy, Suspense, useState } from "react";

// The recipient's page shows the share panel to people who manage the link, so it
// is loaded on demand to keep the two modules from importing each other.
const ShareLinkPage = lazy(() =>
	import("@/components/share-link-page").then((module) => ({
		default: module.ShareLinkPage,
	})),
);

export function CurrentShareLink({
	link,
	canEditSettings,
	canLimitAccess,
	busy,
	noun,
	setDisabled,
	previewChange,
	onEditSettings,
}: {
	link: OsShareLink | null;
	canEditSettings: boolean;
	canLimitAccess: boolean;
	busy: boolean;
	noun: string;
	setDisabled: ReturnType<typeof useShareLinkSettings>["setDisabled"];
	previewChange: ReturnType<typeof useShareLinkSettings>["previewChange"];
	onEditSettings: (link: OsShareLink) => void;
}) {
	const [limiting, setLimiting] = useState(false);
	const [previewing, setPreviewing] = useState(false);
	if (!link) return null;
	const linkOff = shareStatus(link) === "off";
	return (
		<section className="grid gap-2" aria-label="Link" data-share-link-current>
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
								aria-label={germanCopy("Link options", "Link-Optionen")}
								disabled={busy}
							/>
						}
					>
						<DotsThree size={16} weight="bold" />
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end">
						{canEditSettings ? (
							<DropdownMenuItem onClick={() => onEditSettings(link)}>
								<PencilSimple size={14} />{" "}
								{germanCopy("Edit settings", "Einstellungen bearbeiten")}
							</DropdownMenuItem>
						) : null}
						{canLimitAccess && !linkOff && limitRoleOptions(link).length > 1 ? (
							<DropdownMenuItem onClick={() => setLimiting(true)}>
								<ShieldCheck size={14} />{" "}
								{germanCopy("Limit access", "Zugriff einschränken")}
							</DropdownMenuItem>
						) : null}
						{linkOff ? (
							<DropdownMenuItem
								onClick={() =>
									setDisabled.mutate({ shareId: link.id, disabled: false })
								}
							>
								<LinkSimple size={14} />{" "}
								{germanCopy("Turn on link", "Link aktivieren")}
							</DropdownMenuItem>
						) : (
							<DropdownMenuItem
								onClick={() =>
									previewChange.mutate({ kind: "off", shareId: link.id })
								}
							>
								<Prohibit size={14} />{" "}
								{germanCopy("Turn off link", "Link deaktivieren")}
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
								<Prohibit size={14} />{" "}
								{germanCopy("Delete link", "Link löschen")}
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
						<Eye size={14} aria-hidden />{" "}
						{germanCopy("Preview what people see", "Vorschau für Empfänger")}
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
						<DialogTitle>
							{germanCopy(
								"What people with this link see",
								"Das sehen Personen mit diesem Link",
							)}
						</DialogTitle>
						<Text as="p" role="label" tone="secondary" className="m-0">
							{hasPerPersonFileRoles(link)
								? germanCopy(
										"What each person can do depends on their invitation.",
										"Was jede Person tun kann, hängt von ihrer Einladung ab.",
									)
								: germanCopy(
										`Opened with the link's access (${ROLE_LABEL[effectiveShareRole(link)]}), not your own.`,
										"Geöffnet mit dem Zugriff des Links, nicht mit deinem eigenen.",
									)}
						</Text>
					</DialogHeader>
					{previewing ? (
						<Suspense
							fallback={
								<LoadingArea
									label={germanCopy("Loading preview", "Vorschau wird geladen")}
								/>
							}
						>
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
						<LinkSimple size={14} />{" "}
						{germanCopy("Turn link back on", "Link wieder aktivieren")}
					</Button>
					<Text role="label" tone="secondary" className="m-0">
						{link.stoppedByPrivateWorkspace
							? germanCopy(
									`This link stopped working when the workspace became private. Turn it back on to share this ${noun} on its own; the address stays the same.`,
									`Der Link funktioniert nicht mehr, seit der Arbeitsbereich privat ist. Aktiviere ihn wieder, um diese ${germanNoun(noun)} einzeln zu teilen; die Adresse bleibt gleich.`,
								)
							: germanCopy(
									"The link is off. The address is kept — turning it back on revives the same one.",
									"Der Link ist deaktiviert. Die Adresse bleibt erhalten; nach dem Aktivieren gilt dieselbe wieder.",
								)}
					</Text>
				</div>
			) : null}
		</section>
	);
}

export function OtherShareLinks({
	links,
	previewRevoke,
	busy,
	confirmOff,
	setDisabled,
	setConfirmOff,
	canLimitAccess,
}: {
	links: OsShareLink[];
	busy: boolean;
	canLimitAccess: boolean;
} & Pick<
	ReturnType<typeof useShareLinkSettings>,
	"previewRevoke" | "confirmOff" | "setDisabled" | "setConfirmOff"
>) {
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
	return links.length > 0 ? (
		<section
			className="grid gap-1"
			aria-label={germanCopy("Other links", "Weitere Links")}
		>
			<Text as="h3" role="label" tone="strong" className="m-0">
				{germanCopy("Other links", "Weitere Links")}
			</Text>
			<ul className="m-0 grid list-none divide-y divide-kumo-line p-0">
				{links.map((share) => (
					<ShareRow key={share.id} {...rowProps(share)} />
				))}
			</ul>
		</section>
	) : null;
}
