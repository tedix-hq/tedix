import { germanCopy } from "@/shared/os-copy-de";
import { ShareField } from "./share-field";
import { hasPerPersonFileRoles } from "./share-link-labels";
import {
	effectiveShareRole,
	LimitAccessForm,
	limitRoleOptions,
	LinkCeiling,
	ROLE_LABEL,
} from "./share-limit-access";
import {
	shareExpiryLabel,
	type ShareLinkStatus,
	shareStatus,
	shareStatusVariant,
} from "./share-status";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import { DateTimePicker } from "@/components/kumo/date-picker";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Input } from "@/components/kumo/input";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import type { CopyState } from "@/hooks/use-copy-text";
import { useOsFormattingPreferences } from "@/lib/format";
import { absoluteTime, relativeTime } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import {
	ArrowsClockwise,
	CaretRight,
	DotsThree,
	LinkSimple,
	PencilSimple,
	Prohibit,
	ShieldCheck,
} from "@phosphor-icons/react";
import type {
	OsShareLink,
	OsShareResourceType,
	OsShareRevisionMode,
	OsShareRole,
} from "@tedix/api-contract/schemas/os-share-links";
import { useState } from "react";

const STATUS_LABEL: Record<ShareLinkStatus, string> = {
	get active() {
		return germanCopy("Active", "Aktiv");
	},
	get off() {
		return germanCopy("Off", "Aus");
	},
	get expired() {
		return germanCopy("Expired", "Abgelaufen");
	},
	get revoked() {
		return germanCopy("Deleted", "Gelöscht");
	},
};

export function revisionModeLabel(mode: OsShareRevisionMode): string {
	return mode === "pinned"
		? germanCopy("This version", "Diese Version")
		: germanCopy("Latest version", "Neueste Version");
}

/** What a share row asks before a link stops working. */
export type ShareRevokeConfirmation = { activeSessionCount: number };

/**
 * One link: what it allows, in one line, and a quiet menu for the rest
 * (Edit settings, Get a new link, Turn off), each offered only when passed.
 */
export function ShareRow(props: {
	share: OsShareLink;
	onRevoke?: (shareId: string) => void;
	/** Change note, expiry or role in place; owners and admins only. */
	onEditSettings?: (share: OsShareLink) => void;
	onEdit?: (share: OsShareLink) => void;
	revoking?: boolean;
	confirmRevoke?: ShareRevokeConfirmation | null;
	onConfirmRevoke?: (shareId: string) => void;
	onCancelRevoke?: () => void;
	/** This link is open in the edit form below the list. */
	editing?: boolean;
	/** Offer "Limit access": lowering the link's ceiling with a reason. */
	canLimitAccess?: boolean;
}) {
	useOsFormattingPreferences();
	const [limiting, setLimiting] = useState(false);
	const status = shareStatus(props.share);
	const active = status === "active";
	const confirm = props.confirmRevoke;
	const canLimit =
		props.canLimitAccess === true &&
		active &&
		limitRoleOptions(props.share).length > 1;
	const hasMenu =
		active &&
		(props.onEditSettings || props.onEdit || props.onRevoke || canLimit);
	return (
		<li className="grid gap-2 py-2" data-share-row>
			<div className="flex min-h-9 items-center gap-2">
				<LinkSimple size={14} className="shrink-0 text-kumo-subtle" />
				<div className="grid min-w-0 flex-1 gap-0.5">
					<Text
						as="span"
						role="body"
						tone={active ? "strong" : "secondary"}
						className="m-0 truncate"
					>
						{props.share.note || "Link"}
						{props.editing ? " · editing below" : ""}
					</Text>
					<Text
						as="span"
						role="label"
						tone="secondary"
						className="m-0 truncate"
						title={`Created ${absoluteTime(props.share.createdAt)}`}
					>
						{hasPerPersonFileRoles(props.share)
							? "Only people you invite · "
							: props.share.resourceType === "gadget" &&
								  props.share.role === "viewer"
								? "Can comment on review points · "
								: `${ROLE_LABEL[effectiveShareRole(props.share)]} · `}
						{revisionModeLabel(props.share.revisionMode).toLowerCase()} ·{" "}
						{shareExpiryLabel(props.share)} · created{" "}
						{relativeTime(props.share.createdAt)}
					</Text>
				</div>
				{active ? null : (
					<Badge variant={shareStatusVariant(status)}>
						{STATUS_LABEL[status]}
					</Badge>
				)}
				{hasMenu ? (
					<DropdownMenu>
						<DropdownMenuTrigger
							render={
								<Button
									variant="ghost"
									size="icon-sm"
									aria-label={`Options for ${props.share.note || "link"}`}
									disabled={props.revoking}
								/>
							}
						>
							<DotsThree size={16} weight="bold" />
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end">
							{props.onEditSettings ? (
								<DropdownMenuItem
									onClick={() => props.onEditSettings?.(props.share)}
								>
									<PencilSimple size={14} />{" "}
									{germanCopy("Edit settings", "Einstellungen bearbeiten")}
								</DropdownMenuItem>
							) : null}
							{canLimit ? (
								<DropdownMenuItem onClick={() => setLimiting(true)}>
									<ShieldCheck size={14} />{" "}
									{germanCopy("Limit access", "Zugriff beschränken")}
								</DropdownMenuItem>
							) : null}
							{props.onEdit ? (
								<DropdownMenuItem onClick={() => props.onEdit?.(props.share)}>
									<ArrowsClockwise size={14} />{" "}
									{germanCopy("Get a new link", "Neuen Link erstellen")}
								</DropdownMenuItem>
							) : null}
							{props.onRevoke ? (
								<DropdownMenuItem
									variant="destructive"
									onClick={() => props.onRevoke?.(props.share.id)}
								>
									<Prohibit size={14} />{" "}
									{germanCopy("Turn off", "Deaktivieren")}
								</DropdownMenuItem>
							) : null}
						</DropdownMenuContent>
					</DropdownMenu>
				) : null}
			</div>
			<LinkCeiling share={props.share} className="m-0 pl-6" />
			{limiting && canLimit ? (
				<LimitAccessForm
					share={props.share}
					onDone={() => setLimiting(false)}
				/>
			) : null}
			{active && confirm && (
				<Alert variant="warning">
					<Prohibit aria-hidden />
					<AlertTitle>
						{germanCopy("Turn off this link?", "Diesen Link deaktivieren?")}
					</AlertTitle>
					<AlertDescription className="space-y-3">
						<p>
							{germanCopy(
								"It stops working right away.",
								"Er funktioniert danach sofort nicht mehr.",
							)}{" "}
							{confirm.activeSessionCount === 0
								? germanCopy(
										"Nobody has it open now.",
										"Niemand hat ihn gerade geöffnet.",
									)
								: `${confirm.activeSessionCount} ${
										confirm.activeSessionCount === 1
											? "person has"
											: "people have"
									} it open now and will lose access.`}{" "}
							{germanCopy(
								"You can make a new link any time.",
								"Du kannst jederzeit einen neuen Link erstellen.",
							)}
						</p>
						<div className="flex flex-wrap gap-2">
							<Button
								size="sm"
								variant="destructive"
								disabled={props.revoking}
								onClick={() => props.onConfirmRevoke?.(props.share.id)}
							>
								{germanCopy("Turn off link", "Link deaktivieren")}
							</Button>
							<Button size="sm" variant="ghost" onClick={props.onCancelRevoke}>
								{germanCopy("Keep link", "Link behalten")}
							</Button>
						</div>
					</AlertDescription>
				</Alert>
			)}
		</li>
	);
}

const COPY_FAILED_TEXT =
	"Couldn't copy the link. Select it and copy it yourself.";

/**
 * Announces a copy to screen readers and shows the failure to everyone. The
 * button already reads "Copied", so success stays hidden unless asked for.
 */
export function LinkCopyStatus(props: {
	state: CopyState;
	showCopied?: boolean;
}) {
	const failed = props.state === "failed";
	const visible = failed || (props.showCopied && props.state === "copied");
	return (
		<Text
			as="span"
			role="label"
			tone={failed ? "error" : "secondary"}
			className={visible ? "m-0 block" : "sr-only"}
			aria-live="polite"
			data-link-copy-status={props.state}
		>
			{failed
				? COPY_FAILED_TEXT
				: props.state === "copied"
					? germanCopy("Link copied", "Link kopiert")
					: ""}
		</Text>
	);
}

/** A link's address, shown right where the link was made. */
export function FreshLink(props: {
	url: string;
	title?: string;
	note?: string;
	onDismiss?: () => void;
}) {
	return (
		<Surface className="grid gap-2 p-3" data-share-new-link>
			<Text as="span" role="label" tone="strong" className="m-0">
				{props.title ??
					germanCopy("Your link is ready", "Dein Link ist bereit")}
			</Text>
			<div className="min-w-0" data-share-url>
				<ClipboardText
					size="sm"
					text={props.url}
					labels={{ copyAction: germanCopy("Copy link", "Link kopieren") }}
					className="min-w-0 max-w-full"
				/>
			</div>
			{props.onDismiss ? (
				<div className="flex flex-wrap items-center gap-2">
					<Button variant="ghost" size="sm" onClick={props.onDismiss}>
						{germanCopy("Done", "Erledigt")}
					</Button>
				</div>
			) : null}
			{props.note ? (
				<Text role="label" tone="secondary" className="m-0">
					{props.note}
				</Text>
			) : null}
		</Surface>
	);
}

/**
 * Whether the people invited to an app may change its files or only use it.
 * Narrowing to use takes effect on their next save.
 */
export function InvitedRole(props: {
	role: "use" | "edit";
	noun: string;
	pending: boolean;
	onChange: (role: "use" | "edit") => void;
}) {
	return (
		<ShareField
			as="div"
			label={germanCopy("Invited people can", "Eingeladene Personen dürfen")}
			hint={
				props.role === "edit"
					? `They can change this ${props.noun}'s files after confirming their email. Each change is saved under the link they used.`
					: `They can use this ${props.noun}, and what they add or change in it is saved. They can’t change how it works.`
			}
		>
			<div data-share-invited-role={props.role}>
				<SegmentedControl
					ariaLabel={germanCopy(
						"What invited people can do",
						"Was eingeladene Personen tun dürfen",
					)}
					fill
					value={props.role}
					onValueChange={(role) => {
						if (role !== props.role && !props.pending) props.onChange(role);
					}}
					options={[
						{ value: "use", label: germanCopy("Use", "Verwenden") },
						{ value: "edit", label: germanCopy("Edit", "Bearbeiten") },
					]}
				/>
			</div>
		</ShareField>
	);
}

/** The settings one link carries; the same form makes and changes a link. */
export type LinkSettings = {
	role: OsShareRole;
	revisionMode: OsShareRevisionMode;
	note: string;
	expiresAt: Date | null;
	/** Public file links: a new password, null to remove it, absent to keep. */
	password?: string | null;
};

/** The end date offered for a new public file link. */
export function thirtyDaysAhead(): Date {
	return new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
}

export function LinkForm(props: {
	resourceType: OsShareResourceType;
	noun: string;
	initial: LinkSettings;
	cannotPinRevision: boolean;
	/** A file anyone with the address can open: offers a password. */
	publicFile?: boolean;
	/** The link changed in place: same address, so the version it shows stays. */
	editing: OsShareLink | null;
	pending: boolean;
	onSubmit: (settings: LinkSettings) => void;
	onCancel?: () => void;
}) {
	const [settings, setSettings] = useState<LinkSettings>(props.initial);
	const set = (patch: Partial<LinkSettings>) =>
		setSettings((current) => ({ ...current, ...patch }));
	const cannotPin = props.cannotPinRevision;
	const [password, setPassword] = useState("");
	const [removePassword, setRemovePassword] = useState(false);
	const hasPassword = Boolean(props.editing?.hasPassword);
	const shortPassword = password.length > 0 && password.length < 6;
	return (
		<Surface className="grid gap-4 p-3" data-share-form>
			<Text as="h3" role="label" tone="strong" className="m-0">
				{props.editing
					? `Settings for “${props.editing.note || "Link"}”`
					: germanCopy("New link with options", "Neuer Link mit Optionen")}
			</Text>
			{(props.resourceType === "gadget" ||
				props.resourceType === "workspace") && (
				<ShareField
					as="div"
					label={germanCopy(
						"People with the link can",
						"Personen mit dem Link dürfen",
					)}
				>
					<SegmentedControl
						ariaLabel={germanCopy(
							"Share access role",
							"Zugriffsrechte für den Link",
						)}
						fill
						value={settings.role as "use" | "edit" | "build"}
						onValueChange={(role) => set({ role })}
						options={[
							{ value: "use", label: germanCopy("Use", "Verwenden") },
							// Editing is for people the link names, one app at a time.
							...(props.resourceType === "gadget" &&
							props.editing?.access === "invited"
								? [
										{
											value: "edit" as const,
											label: germanCopy("Edit", "Bearbeiten"),
										},
									]
								: []),
							{ value: "build", label: germanCopy("Build", "Erstellen") },
						]}
					/>
				</ShareField>
			)}
			{props.editing || props.resourceType === "folder" ? null : (
				<ShareField
					as="div"
					label={germanCopy("Link shows", "Der Link zeigt")}
					hint={
						cannotPin
							? `Save this ${props.noun} first to share a fixed version.`
							: undefined
					}
				>
					<SegmentedControl
						ariaLabel={germanCopy(
							"Share revision behavior",
							"Version für die Freigabe",
						)}
						fill
						value={settings.revisionMode}
						onValueChange={(revisionMode) => set({ revisionMode })}
						options={
							cannotPin
								? [
										{
											value: "living",
											label: germanCopy("Latest version", "Neueste Version"),
										},
									]
								: [
										{
											value: "living",
											label: germanCopy("Latest version", "Neueste Version"),
										},
										{
											value: "pinned",
											label: germanCopy("This version", "Diese Version"),
										},
									]
						}
					/>
				</ShareField>
			)}
			<ShareField
				label={germanCopy("Note (optional)", "Notiz (optional)")}
				hint={germanCopy(
					"Everyone who opens the link sees this note.",
					"Alle, die den Link öffnen, sehen diese Notiz.",
				)}
			>
				<Input
					value={settings.note}
					onChange={(event) => set({ note: event.target.value })}
					aria-label={germanCopy("Share note", "Notiz zur Freigabe")}
					maxLength={240}
					placeholder={germanCopy(
						"For example: for the team to review",
						"Zum Beispiel: zur Prüfung durch das Team",
					)}
				/>
			</ShareField>
			{/* A composite control has no single labellable input, so this is a
			    described group rather than an implicit <label>. */}
			<ShareField
				as="div"
				label={germanCopy("Expires (optional)", "Läuft ab (optional)")}
			>
				<DateTimePicker
					aria-label={germanCopy("Link expiry", "Ablaufdatum des Links")}
					value={settings.expiresAt}
					onChange={(expiresAt) => set({ expiresAt })}
					min={new Date()}
					placeholder={germanCopy("Never", "Nie")}
				/>
				{props.publicFile ? (
					<div className="flex flex-wrap items-center gap-2">
						<Button
							type="button"
							size="sm"
							variant="secondary"
							onClick={() => set({ expiresAt: thirtyDaysAhead() })}
						>
							{germanCopy("30 days from now", "In 30 Tagen")}
						</Button>
						<Text as="span" role="label" tone="secondary" className="m-0">
							{germanCopy(
								"Suggested for public links.",
								"Für öffentliche Links empfohlen.",
							)}
						</Text>
					</div>
				) : null}
			</ShareField>
			{props.publicFile ? (
				<ShareField
					label={germanCopy("Password (optional)", "Passwort (optional)")}
					hint={
						shortPassword
							? germanCopy(
									"Use at least 6 characters.",
									"Nimm mindestens 6 Zeichen.",
								)
							: hasPassword
								? germanCopy(
										"This link has a password. Leave empty to keep it.",
										"Dieser Link hat ein Passwort. Leer lassen, um es zu behalten.",
									)
								: germanCopy(
										"Send it separately from the link. Tedix can't show it again.",
										"Schick es getrennt vom Link. Tedix kann es nicht erneut anzeigen.",
									)
					}
				>
					<Input
						type="password"
						autoComplete="new-password"
						aria-label={germanCopy("Link password", "Passwort für den Link")}
						value={password}
						maxLength={128}
						disabled={removePassword}
						onChange={(event) => setPassword(event.target.value)}
					/>
				</ShareField>
			) : null}
			{props.publicFile && hasPassword ? (
				<Button
					type="button"
					size="sm"
					variant="ghost"
					className="justify-self-start"
					aria-pressed={removePassword}
					onClick={() => {
						setPassword("");
						setRemovePassword((current) => !current);
					}}
				>
					{removePassword
						? germanCopy("Keep the password", "Passwort behalten")
						: germanCopy("Remove the password", "Passwort entfernen")}
				</Button>
			) : null}
			{props.editing ? (
				<Text role="label" tone="secondary" className="m-0">
					{germanCopy(
						"The link stays the same; people who have it see the new settings.",
						"Der Link bleibt gleich. Personen mit dem Link sehen die neuen Einstellungen.",
					)}
				</Text>
			) : null}
			<div className="flex flex-wrap gap-2">
				<Button
					className="flex-1 justify-center"
					loading={props.pending}
					disabled={
						props.pending ||
						shortPassword ||
						(settings.revisionMode === "pinned" && cannotPin)
					}
					onClick={() =>
						props.onSubmit({
							...settings,
							...(props.publicFile && removePassword
								? { password: null }
								: props.publicFile && password
									? { password }
									: {}),
						})
					}
				>
					{props.editing ? (
						germanCopy("Save", "Speichern")
					) : (
						<>
							<LinkSimple size={14} />{" "}
							{germanCopy("Create link", "Link erstellen")}
						</>
					)}
				</Button>
				{props.onCancel && (
					<Button variant="ghost" onClick={props.onCancel}>
						{germanCopy("Cancel", "Abbrechen")}
					</Button>
				)}
			</div>
		</Surface>
	);
}

/** Review rounds live in the app's Review tab; Share only points there. */
export function ReviewEntry(props: { onOpen: () => void }) {
	const context = useOsOperationalContext();
	// The API lets only the organization owner send a round.
	if (context.data?.authority.role !== "owner") return null;
	return (
		<div className="border-kumo-line border-t pt-2">
			<Button
				variant="ghost"
				size="sm"
				className="-mx-2 justify-start"
				onClick={props.onOpen}
				data-share-review-entry
			>
				{germanCopy("Ask people to review items", "Andere um Prüfung bitten")}
				<CaretRight size={12} aria-hidden />
			</Button>
		</div>
	);
}

/** The link's permanent address, always on show, with a copy button. */
export function PermanentUrl(props: { url: string; off?: boolean }) {
	if (props.off)
		return (
			<Text
				as="code"
				role="label"
				tone="secondary"
				className="m-0 min-w-0 select-all truncate rounded-md bg-kumo-recessed px-2 py-1.5 font-mono line-through"
				data-share-permanent-url
				data-share-url
			>
				{props.url}
			</Text>
		);
	return (
		<div className="min-w-0" data-share-permanent-url data-share-url>
			<ClipboardText
				size="sm"
				text={props.url}
				labels={{ copyAction: germanCopy("Copy link", "Link kopieren") }}
				className="min-w-0 max-w-full"
			/>
		</div>
	);
}
