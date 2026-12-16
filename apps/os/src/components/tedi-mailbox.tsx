import {
	Collection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { TediMailboxReply } from "@/components/tedi-mailbox-reply";
import { ViewOriginal } from "@/components/tedi-mailbox-original";
import { SettingsRecordRow } from "@/components/tedi-settings-forms";
import { EnvelopeSimple, Plus, Trash } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { EmailRoutingPolicy } from "@tedix/api-contract/schemas/tedi-email";
import { useEffect, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	AlertDialogTrigger,
} from "@/components/kumo/alert-dialog";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { toast } from "@/components/kumo/toast";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import {
	tediDetailQueryOptions,
	tediEmailAddressesQueryOptions,
	tediEmailInboxQueryOptions,
	tediEmailThreadQueryOptions,
	tediEmailTrustedRecipientsQueryOptions,
} from "@/lib/query-options/tedis";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import {
	formatBytes,
	sentenceCase,
	useOsFormattingPreferences,
} from "@/lib/format";
import { absoluteTime, relativeTime } from "@/lib/time";

type EmailAddress = Awaited<
	ReturnType<typeof osApi.tediEmail.listAddresses>
>["addresses"][number];
type InboxThread = Awaited<
	ReturnType<typeof osApi.tediEmail.listInbox>
>["threads"][number];
type ThreadMessage = Awaited<
	ReturnType<typeof osApi.tediEmail.readThread>
>["messages"][number];
type InboxFilter = NonNullable<
	Parameters<typeof tediEmailInboxQueryOptions>[1]
>;

export const TEDI_EMAIL_DOMAIN = "tedix.tech";
export const DEFAULT_SPAM_THRESHOLD = 5;

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** The primary row first, then plus aliases, then anything platform-managed. */
const KIND_RANK: Record<EmailAddress["kind"], number> = {
	primary: 0,
	plus: 1,
	alias: 2,
	custom_domain: 3,
};

function sortAddresses(addresses: readonly EmailAddress[]) {
	return [...addresses].sort(
		(a, b) =>
			KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
			a.address.localeCompare(b.address),
	);
}

/**
 * Form text → policy entries. Entries are split on newlines and commas,
 * trimmed and lowercased so the server's strict schema never rejects a
 * capitalised paste, and de-duplicated in first-seen order.
 */
function parseSenderEntries(text: string): string[] {
	const seen = new Set<string>();
	for (const raw of text.split(/[\n,]/)) {
		const entry = raw.trim().toLowerCase();
		if (entry && !seen.has(entry)) seen.add(entry);
	}
	return [...seen];
}

const SENDER_EMAIL = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
const SENDER_DOMAIN = /^@[a-z0-9.-]+\.[a-z]{2,}$/;

function invalidSenderEntries(entries: readonly string[]): string[] {
	return entries.filter(
		(entry) => !SENDER_EMAIL.test(entry) && !SENDER_DOMAIN.test(entry),
	);
}

/** Reads the stored JSON policy defensively; unknown shapes fall back to defaults. */
export function readRoutingPolicy(
	policy: EmailAddress["routingPolicy"],
): Required<Pick<EmailRoutingPolicy, "untrustedSenders" | "spamThreshold">> & {
	allowedSenders: string[];
	source: string | undefined;
} {
	const raw = (policy ?? {}) as Record<string, unknown>;
	const allowed = Array.isArray(raw.allowedSenders)
		? raw.allowedSenders.filter(
				(entry): entry is string => typeof entry === "string",
			)
		: [];
	return {
		allowedSenders: allowed,
		source: typeof raw.source === "string" ? raw.source : undefined,
		untrustedSenders:
			raw.untrustedSenders === "quarantine" ? "quarantine" : "deliver",
		spamThreshold:
			typeof raw.spamThreshold === "number" &&
			Number.isFinite(raw.spamThreshold)
				? raw.spamThreshold
				: DEFAULT_SPAM_THRESHOLD,
	};
}

/** A plus tag is the `tag` in `{slug}+{tag}@tedix.tech`: lowercase, no spaces or `@`. */
function normalizePlusTag(tag: string): string | null {
	const value = tag.trim().toLowerCase();
	return /^[a-z0-9._-]{1,64}$/.test(value) ? value : null;
}

export const ADDRESS_STATUS_VARIANTS: Record<
	EmailAddress["status"],
	BadgeVariant
> = { active: "success", paused: "warning", reserved: "outline" };

export const THREAD_STATUS_VARIANTS: Record<
	InboxThread["status"],
	BadgeVariant
> = { open: "primary", archived: "secondary", spam: "error" };

const INBOX_FILTERS: readonly { value: InboxFilter; label: string }[] = [
	{ value: "open", label: "Open" },
	{ value: "archived", label: "Archived" },
	{ value: "spam", label: "Spam" },
	{ value: "all", label: "All" },
];

function formatRecipient(
	recipient: { email: string; name?: string | null } | null | undefined,
): string {
	if (!recipient) return "No sender listed";
	return recipient.name
		? `${recipient.name} <${recipient.email}>`
		: recipient.email;
}

// ---------------------------------------------------------------------------
// Address card
// ---------------------------------------------------------------------------

function AddressCard({
	tediId,
	slug,
	addresses,
}: {
	tediId: string;
	slug: string | null;
	addresses: EmailAddress[];
}) {
	const queryClient = useQueryClient();
	const [plusTag, setPlusTag] = useState("");
	const [showPlus, setShowPlus] = useState(false);
	const invalidate = () =>
		queryClient.invalidateQueries({ queryKey: osQueryKeys.tediEmail() });

	const create = useMutation({
		...osQuery.tediEmail.createAddress.mutationOptions(),
		onSuccess: async (result) => {
			await invalidate();
			setPlusTag("");
			setShowPlus(false);
			toast.success(`${result.address.address} is ready`);
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Could not create the address")),
	});
	const update = useMutation({
		...osQuery.tediEmail.updateAddress.mutationOptions(),
		onSuccess: async (result) => {
			await invalidate();
			toast.success(
				result.address.status === "paused"
					? `${result.address.address} paused`
					: `${result.address.address} resumed`,
			);
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Could not update the address")),
	});
	const remove = useMutation({
		...osQuery.tediEmail.deleteAddress.mutationOptions(),
		onSuccess: async (result) => {
			await invalidate();
			toast.success(`${result.address} retired`);
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Could not retire the address")),
	});

	const primaryAddress = slug ? `${slug}@${TEDI_EMAIL_DOMAIN}` : null;
	const primary = addresses.find((row) => row.kind === "primary") ?? null;
	const busy = create.isPending || update.isPending || remove.isPending;

	if (addresses.length === 0) {
		return (
			<Card>
				<CardHeader>
					<CardTitle>Mailbox</CardTitle>
					<CardDescription>
						Give this tedi its own email address. Mail sent to it lands in the
						inbox below and starts a turn.
					</CardDescription>
				</CardHeader>
				<CardContent>
					<Empty>
						<EmptyHeader>
							<EmptyMedia variant="icon">
								<EnvelopeSimple aria-hidden />
							</EmptyMedia>
							<EmptyTitle>No mailbox yet</EmptyTitle>
							<EmptyDescription>
								{primaryAddress
									? `Enabling creates and activates ${primaryAddress}.`
									: "The tedi needs a slug before a mailbox can be enabled."}
							</EmptyDescription>
						</EmptyHeader>
						<Button
							variant="default"
							disabled={!primaryAddress || busy}
							onClick={() => {
								if (!primaryAddress) return;
								create.mutate({
									tediId,
									address: primaryAddress,
									kind: "primary",
								});
							}}
						>
							Enable mailbox
						</Button>
					</Empty>
				</CardContent>
			</Card>
		);
	}

	return (
		<Card>
			<CardHeader>
				<CardTitle>Mailbox</CardTitle>
				<CardDescription>
					Addresses that route to this tedi. Pausing keeps the address but stops
					new mail from starting a turn.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-3">
				<Collection aria-label="Mailbox addresses">
					{sortAddresses(addresses).map((row) => (
						<SettingsRecordRow
							key={row.id}
							title={
								<div className="flex min-w-0 flex-wrap items-center gap-2">
									<Text role="body" tone="mono" className="break-all">
										{row.address}
									</Text>
									<Badge variant={ADDRESS_STATUS_VARIANTS[row.status]}>
										{sentenceCase(row.status)}
									</Badge>
									{row.kind !== "primary" && (
										<Badge variant="outline">{sentenceCase(row.kind)}</Badge>
									)}
								</div>
							}
							trailing={
								<div className="flex items-center gap-2">
									{row.status !== "reserved" && (
										<Button
											variant="secondary"
											size="sm"
											disabled={busy}
											onClick={() =>
												update.mutate({
													tediId,
													addressId: row.id,
													status: row.status === "paused" ? "active" : "paused",
												})
											}
										>
											{row.status === "paused" ? "Resume" : "Pause"}
										</Button>
									)}
									<AlertDialog>
										<AlertDialogTrigger
											render={
												<Button
													variant="ghost"
													size="sm"
													disabled={busy}
													aria-label={`Retire ${row.address}`}
												>
													<Trash aria-hidden />
													Retire
												</Button>
											}
										/>
										<AlertDialogContent>
											<AlertDialogHeader>
												<AlertDialogTitle>
													Retire {row.address}?
												</AlertDialogTitle>
												<AlertDialogDescription>
													Mail sent to this address stops routing immediately.
													Stored threads and messages are kept.
												</AlertDialogDescription>
											</AlertDialogHeader>
											<AlertDialogFooter>
												<AlertDialogCancel>Cancel</AlertDialogCancel>
												<AlertDialogAction
													disabled={remove.isPending}
													onClick={() =>
														remove.mutate({ tediId, addressId: row.id })
													}
												>
													Retire address
												</AlertDialogAction>
											</AlertDialogFooter>
										</AlertDialogContent>
									</AlertDialog>
								</div>
							}
						/>
					))}
				</Collection>

				{primary && slug && (
					<div className="space-y-2">
						{showPlus ? (
							<form
								className="flex flex-wrap items-end gap-2"
								onSubmit={(event) => {
									event.preventDefault();
									const tag = normalizePlusTag(plusTag);
									if (!tag) {
										toast.error(
											"Use letters, numbers, dots, dashes or underscores for the tag",
										);
										return;
									}
									create.mutate({
										tediId,
										address: `${slug}+${tag}@${TEDI_EMAIL_DOMAIN}`,
										kind: "plus",
									});
								}}
							>
								<div className="space-y-1">
									<Label htmlFor="mailbox-plus-tag">Plus alias tag</Label>
									<div className="flex items-center gap-1">
										<Text role="body" tone="mono-secondary">
											{slug}+
										</Text>
										<Input
											id="mailbox-plus-tag"
											value={plusTag}
											placeholder="invoices"
											onChange={(event) => setPlusTag(event.target.value)}
										/>
										<Text role="body" tone="mono-secondary">
											@{TEDI_EMAIL_DOMAIN}
										</Text>
									</div>
								</div>
								<Button type="submit" variant="secondary" disabled={busy}>
									Add alias
								</Button>
								<Button
									type="button"
									variant="ghost"
									onClick={() => setShowPlus(false)}
								>
									Cancel
								</Button>
							</form>
						) : (
							<Button
								variant="ghost"
								size="sm"
								disabled={busy}
								onClick={() => setShowPlus(true)}
							>
								<Plus aria-hidden />
								Add plus alias
							</Button>
						)}
					</div>
				)}
			</CardContent>
		</Card>
	);
}

// ---------------------------------------------------------------------------
// Sender policy card
// ---------------------------------------------------------------------------

export function SenderPolicyCard({
	tediId,
	address,
}: {
	tediId: string;
	address: EmailAddress;
}) {
	const queryClient = useQueryClient();
	const stored = readRoutingPolicy(address.routingPolicy);
	const [senders, setSenders] = useState(stored.allowedSenders.join("\n"));
	const [untrusted, setUntrusted] = useState<"deliver" | "quarantine">(
		stored.untrustedSenders,
	);
	const [threshold, setThreshold] = useState(String(stored.spamThreshold));

	// Re-seed the form from the server copy whenever the row's policy changes
	// (another admin saved, or our own save returned a normalized copy).
	const policyKey = JSON.stringify(address.routingPolicy ?? null);
	useEffect(() => {
		const next = readRoutingPolicy(address.routingPolicy);
		setSenders(next.allowedSenders.join("\n"));
		setUntrusted(next.untrustedSenders);
		setThreshold(String(next.spamThreshold));
	}, [policyKey]);

	const save = useMutation({
		...osQuery.tediEmail.updateAddress.mutationOptions(),
		onSuccess: async () => {
			await queryClient.invalidateQueries({
				queryKey: osQueryKeys.tediEmail(),
			});
			toast.success("Sender policy saved");
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Could not save the sender policy")),
	});

	const entries = parseSenderEntries(senders);
	const invalid = invalidSenderEntries(entries);
	const thresholdValue = Number(threshold);
	const thresholdInvalid =
		threshold.trim() === "" ||
		!Number.isFinite(thresholdValue) ||
		thresholdValue < 0 ||
		thresholdValue > 20;

	return (
		<Card>
			<CardHeader>
				<CardTitle>Sender policy</CardTitle>
				<CardDescription>
					Trusted senders get the tedi's full tool set; everyone else can only
					receive a short reply.
				</CardDescription>
			</CardHeader>
			<CardContent>
				<form
					className="space-y-4"
					aria-label="Sender policy"
					onSubmit={(event) => {
						event.preventDefault();
						if (invalid.length > 0 || thresholdInvalid) return;
						// Policy-only save: status is omitted so a concurrent pause/resume
						// is never clobbered, and the creating surface's `source` label is kept.
						const routingPolicy: EmailRoutingPolicy = {
							allowedSenders: entries,
							untrustedSenders: untrusted,
							spamThreshold: thresholdValue,
							...(stored.source ? { source: stored.source } : {}),
						};
						save.mutate({ tediId, addressId: address.id, routingPolicy });
					}}
				>
					<div className="grid min-w-0 gap-1">
						<Label htmlFor="mailbox-trusted-senders">Trusted senders</Label>
						<Textarea
							id="mailbox-trusted-senders"
							className="min-h-24 font-mono"
							value={senders}
							placeholder={"ana@example.com\n@example.com"}
							onChange={(event) => setSenders(event.target.value)}
							aria-describedby={
								invalid.length > 0
									? "mailbox-trusted-senders-help mailbox-trusted-senders-error"
									: "mailbox-trusted-senders-help"
							}
							aria-invalid={invalid.length > 0 || undefined}
						/>
						<Text
							id="mailbox-trusted-senders-help"
							role="caption"
							tone="secondary"
						>
							One per line: an email address or an @domain suffix. A sender is
							trusted only when its mail passes DKIM and DMARC.
						</Text>
						{invalid.length > 0 && (
							<Text
								id="mailbox-trusted-senders-error"
								role="caption"
								tone="error"
							>
								Not an email or @domain: {invalid.join(", ")}
							</Text>
						)}
					</div>

					<div className="grid gap-4 sm:grid-cols-2">
						<div className="space-y-1">
							<Label htmlFor="mailbox-untrusted-senders">
								Untrusted senders
							</Label>
							<Select
								value={untrusted}
								items={{
									deliver: "Deliver with reply-only tools",
									quarantine: "Quarantine as spam",
								}}
								onValueChange={(value) =>
									setUntrusted(
										value === "quarantine" ? "quarantine" : "deliver",
									)
								}
							>
								<SelectTrigger
									id="mailbox-untrusted-senders"
									className="w-full"
									aria-label="Untrusted senders"
								>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="deliver">
										Deliver with reply-only tools
									</SelectItem>
									<SelectItem value="quarantine">Quarantine as spam</SelectItem>
								</SelectContent>
							</Select>
							<Text role="caption" tone="secondary">
								Deliver lets the tedi answer briefly; Quarantine files the mail
								as spam without a turn.
							</Text>
						</div>
						<div className="space-y-1">
							<Label htmlFor="mailbox-spam-threshold">Spam threshold</Label>
							<Input
								id="mailbox-spam-threshold"
								type="number"
								min={0}
								max={20}
								step={0.5}
								value={threshold}
								onChange={(event) => setThreshold(event.target.value)}
								aria-describedby={
									thresholdInvalid ? "mailbox-spam-threshold-error" : undefined
								}
								aria-invalid={thresholdInvalid || undefined}
							/>
							<Text role="caption" tone="secondary">
								Mail scoring at or above this is spam. Default{" "}
								{DEFAULT_SPAM_THRESHOLD}; lower is stricter.
							</Text>
							{thresholdInvalid && (
								<Text
									id="mailbox-spam-threshold-error"
									role="caption"
									tone="error"
								>
									Enter a spam threshold from 0 to 20.
								</Text>
							)}
						</div>
					</div>

					<div className="flex justify-end">
						<Button
							type="submit"
							variant="default"
							disabled={
								save.isPending || invalid.length > 0 || thresholdInvalid
							}
						>
							Save policy
						</Button>
					</div>
				</form>
			</CardContent>
		</Card>
	);
}

// ---------------------------------------------------------------------------
// Trusted recipients card
// ---------------------------------------------------------------------------

/** Mirrors the API gate: listing, adding and revoking need `settings:manage`. */
export function useCanManageTrustedRecipients(): boolean {
	const context = useOsOperationalContext();
	return (
		context.data?.authority.permissions.includes("settings:manage") ?? false
	);
}

export function TrustedRecipientsCard({ tediId }: { tediId: string }) {
	const queryClient = useQueryClient();
	const [value, setValue] = useState("");
	const [rejection, setRejection] = useState<string | null>(null);
	const recipients = useQuery(tediEmailTrustedRecipientsQueryOptions(tediId));
	const invalidate = () =>
		queryClient.invalidateQueries({ queryKey: osQueryKeys.tediEmail() });

	const add = useMutation({
		...osQuery.tediEmail.addTrustedRecipient.mutationOptions(),
		onSuccess: async (result) => {
			await invalidate();
			setValue("");
			setRejection(null);
			toast.success(`${result.recipient.address} trusted`);
		},
		// The server owns validation: show its wording next to the field.
		onError: (error) =>
			setRejection(errorMessage(error, "Could not trust this address")),
	});
	const revoke = useMutation({
		...osQuery.tediEmail.revokeTrustedRecipient.mutationOptions(),
		onSuccess: async (result) => {
			await invalidate();
			toast.success(`${result.recipient.address} no longer trusted`);
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Could not revoke the address")),
	});

	const rows = recipients.data?.recipients ?? [];

	return (
		<Card data-testid="trusted-recipients">
			<CardHeader>
				<CardTitle>Trusted recipients</CardTitle>
				<CardDescription>
					Exact addresses this tedi may email without an approval card.
					Wildcards and whole domains are not accepted.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-3">
				{recipients.isPending && <ListSkeleton rows={2} rowClassName="h-12" />}
				{recipients.isError && (
					<LoadError
						title="Trusted recipients could not be loaded"
						error={recipients.error}
						onRetry={() => void recipients.refetch()}
						retrying={recipients.isFetching}
						className="[overflow-wrap:anywhere]"
					/>
				)}
				{recipients.isSuccess && rows.length === 0 && (
					<Text tone="secondary">
						No trusted recipients. Every email this tedi sends needs approval.
					</Text>
				)}
				{rows.length > 0 && (
					<Collection aria-label="Trusted recipients">
						{rows.map((row) => (
							<SettingsRecordRow
								key={row.id}
								title={
									<Text role="body" tone="mono" className="break-all">
										{row.address}
									</Text>
								}
								trailing={
									<AlertDialog>
										<AlertDialogTrigger
											render={
												<Button
													variant="ghost"
													size="sm"
													disabled={revoke.isPending}
													aria-label={`Revoke ${row.address}`}
												>
													<Trash aria-hidden />
													Revoke
												</Button>
											}
										/>
										<AlertDialogContent>
											<AlertDialogHeader>
												<AlertDialogTitle>
													Revoke {row.address}?
												</AlertDialogTitle>
												<AlertDialogDescription>
													Emails to this address will need approval again.
												</AlertDialogDescription>
											</AlertDialogHeader>
											<AlertDialogFooter>
												<AlertDialogCancel>Cancel</AlertDialogCancel>
												<AlertDialogAction
													disabled={revoke.isPending}
													onClick={() =>
														revoke.mutate({ tediId, recipientId: row.id })
													}
												>
													Revoke
												</AlertDialogAction>
											</AlertDialogFooter>
										</AlertDialogContent>
									</AlertDialog>
								}
							/>
						))}
					</Collection>
				)}
				<form
					className="flex flex-wrap items-start gap-2"
					aria-label="Add trusted recipient"
					onSubmit={(event) => {
						event.preventDefault();
						const address = value.trim();
						if (!address) return;
						setRejection(null);
						add.mutate({ tediId, address });
					}}
				>
					<div className="min-w-0 flex-1 space-y-1">
						<Label htmlFor="mailbox-trusted-recipient">Email address</Label>
						<Input
							id="mailbox-trusted-recipient"
							type="text"
							value={value}
							placeholder="partner@example.com"
							onChange={(event) => {
								setValue(event.target.value);
								setRejection(null);
							}}
							aria-describedby={
								rejection ? "mailbox-trusted-rejection" : undefined
							}
							aria-invalid={rejection ? true : undefined}
						/>
						{rejection && (
							<Text role="caption" tone="error" id="mailbox-trusted-rejection">
								{rejection}
							</Text>
						)}
					</div>
					<Button
						type="submit"
						variant="secondary"
						className="mt-6"
						disabled={add.isPending || value.trim() === ""}
					>
						Trust address
					</Button>
				</form>
			</CardContent>
		</Card>
	);
}

// ---------------------------------------------------------------------------
// Inbox card
// ---------------------------------------------------------------------------

const ATTACHMENT_DOWNLOAD_LIMIT = 2_000_000;

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

function AttachmentList({
	tediId,
	attachments,
}: {
	tediId: string;
	attachments: ThreadMessage["attachments"];
}) {
	const download = useMutation({
		mutationFn: async (
			attachment: NonNullable<ThreadMessage["attachments"]>[number],
		) => {
			const result = await osApi.tediEmail.getAttachment({
				tediId,
				attachmentId: attachment.id,
				maxBytes: ATTACHMENT_DOWNLOAD_LIMIT,
			});
			if (result.truncated || !result.contentBase64) {
				throw new Error("This attachment is too large to download here.");
			}
			const blob = new Blob([base64ToBytes(result.contentBase64)], {
				type:
					result.contentType ??
					attachment.contentType ??
					"application/octet-stream",
			});
			const url = URL.createObjectURL(blob);
			const link = document.createElement("a");
			link.href = url;
			link.download = attachment.filename ?? "attachment";
			document.body.appendChild(link);
			link.click();
			link.remove();
			setTimeout(() => URL.revokeObjectURL(url), 10_000);
		},
		onError: (error) => toast.error(errorMessage(error)),
	});
	if (!attachments || attachments.length === 0) return null;
	return (
		<ul className="space-y-1 pt-1" aria-label="Attachments">
			{attachments.map((attachment) => {
				const tooLarge = (attachment.size ?? 0) > ATTACHMENT_DOWNLOAD_LIMIT;
				return (
					<li
						key={attachment.id}
						className="flex flex-wrap items-center justify-between gap-2"
					>
						<Text role="caption" className="break-all">
							{attachment.filename ?? "Unnamed attachment"}
							{attachment.size != null
								? ` (${formatBytes(attachment.size)})`
								: ""}
						</Text>
						<Button
							variant="secondary"
							size="sm"
							disabled={tooLarge || !attachment.r2Key || download.isPending}
							onClick={() => download.mutate(attachment)}
						>
							{tooLarge ? "Too large" : "Download"}
						</Button>
					</li>
				);
			})}
		</ul>
	);
}

function ThreadMessages({
	tediId,
	threadId,
}: {
	tediId: string;
	threadId: string;
}) {
	useOsFormattingPreferences();
	const thread = useQuery(tediEmailThreadQueryOptions(tediId, threadId));
	if (thread.isPending) return <ListSkeleton rows={2} rowClassName="h-16" />;
	return (
		<div className="space-y-2">
			{thread.isError && (
				<LoadError
					title="Could not load this thread"
					error={thread.error}
					onRetry={() => void thread.refetch()}
					retrying={thread.isFetching}
					className="[overflow-wrap:anywhere]"
				/>
			)}
			{thread.isSuccess && thread.data.messages.length === 0 && (
				<Text tone="secondary">No messages in this thread.</Text>
			)}
			<ol className="space-y-2" aria-label="Thread messages">
				{thread.data?.messages.map((message: ThreadMessage) => (
					<li key={message.id}>
						<Surface className="space-y-1 p-3">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<Text role="label">
									{message.direction === "outbound"
										? `To ${message.to.map(formatRecipient).join(", ")}`
										: `${message.from ? "From " : ""}${formatRecipient(message.from)}`}
								</Text>
								<Text role="caption" tone="secondary">
									{(message.receivedAt ?? message.sentAt)
										? absoluteTime(
												(message.receivedAt ?? message.sentAt) as string,
											)
										: ""}
								</Text>
							</div>
							<Text role="body" className="whitespace-pre-wrap break-words">
								{message.textBody ?? message.bodyPreview ?? "(no text body)"}
							</Text>
							<AttachmentList
								tediId={tediId}
								attachments={message.attachments}
							/>
							<ViewOriginal tediId={tediId} messageId={message.id} />
						</Surface>
					</li>
				))}
			</ol>
			{thread.isSuccess && (
				<TediMailboxReply
					tediId={tediId}
					threadId={threadId}
					messages={thread.data.messages}
				/>
			)}
		</div>
	);
}

export function InboxCard({ tediId }: { tediId: string }) {
	useOsFormattingPreferences();
	const queryClient = useQueryClient();
	const [filter, setFilter] = useState<InboxFilter>("open");
	const [openThreadId, setOpenThreadId] = useState<string | null>(null);
	const inbox = useQuery(tediEmailInboxQueryOptions(tediId, filter));

	const mark = useMutation({
		...osQuery.tediEmail.mark.mutationOptions(),
		onSuccess: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.tediEmail() }),
		onError: (error) =>
			toast.error(errorMessage(error, "Could not update the thread")),
	});

	return (
		<Card>
			<CardHeader>
				<CardTitle>Inbox</CardTitle>
				<CardDescription>
					Mail this tedi has received. Open a thread to read its messages.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-3">
				<SegmentedControl
					ariaLabel="Inbox filter"
					value={filter}
					onValueChange={(value) => {
						setFilter(value);
						setOpenThreadId(null);
					}}
					options={INBOX_FILTERS}
					compact
				/>

				{inbox.isPending && <ListSkeleton rows={3} rowClassName="h-14" />}
				{inbox.isError && (
					<LoadError
						title="The inbox is unavailable"
						error={inbox.error}
						onRetry={() => void inbox.refetch()}
						retrying={inbox.isFetching}
						className="[overflow-wrap:anywhere]"
					/>
				)}
				{inbox.isSuccess && inbox.data.threads.length === 0 && (
					<Empty>
						<EmptyHeader>
							<EmptyMedia variant="icon">
								<EnvelopeSimple aria-hidden />
							</EmptyMedia>
							<EmptyTitle>Nothing here</EmptyTitle>
							<EmptyDescription>
								No {filter === "all" ? "" : `${filter} `}threads yet.
							</EmptyDescription>
						</EmptyHeader>
					</Empty>
				)}
				{inbox.data && inbox.data.threads.length > 0 && (
					<ul className="space-y-2" aria-label="Inbox threads">
						{inbox.data.threads.map((thread) => {
							const expanded = openThreadId === thread.id;
							const sender = formatRecipient(
								thread.latestMessage?.direction === "inbound"
									? thread.latestMessage.from
									: (thread.participants?.[0] ?? thread.latestMessage?.from),
							);
							return (
								<li key={thread.id} data-thread-id={thread.id}>
									<Surface className="space-y-2 p-3">
										<Button
											variant="ghost"
											multiline
											type="button"
											className="w-full justify-between text-left"
											aria-expanded={expanded}
											onClick={() => {
												setOpenThreadId(expanded ? null : thread.id);
												if (!expanded && thread.unreadCount > 0) {
													mark.mutate({
														tediId,
														threadId: thread.id,
														read: true,
													});
												}
											}}
										>
											<div className="min-w-0 space-y-0.5">
												<div className="flex flex-wrap items-center gap-2">
													<Text
														role="body"
														weight={
															thread.unreadCount > 0 ? "semibold" : "normal"
														}
													>
														{thread.latestMessage?.subject ||
															thread.subjectNorm ||
															"(no subject)"}
													</Text>
													{thread.unreadCount > 0 && (
														<Badge variant="primary">
															{thread.unreadCount} unread
														</Badge>
													)}
													<Badge
														variant={THREAD_STATUS_VARIANTS[thread.status]}
													>
														{sentenceCase(thread.status)}
													</Badge>
													{thread.senderTrust === "untrusted" && (
														<Badge variant="error">Unverified sender</Badge>
													)}
												</div>
												<Text role="caption" tone="secondary">
													{sender}
												</Text>
											</div>
											<Text
												role="caption"
												tone="secondary"
												title={absoluteTime(thread.lastMessageAt)}
											>
												{relativeTime(thread.lastMessageAt)}
											</Text>
										</Button>
										<div className="flex flex-wrap gap-2">
											{thread.unreadCount > 0 && (
												<Button
													variant="ghost"
													size="sm"
													disabled={mark.isPending}
													onClick={() =>
														mark.mutate({
															tediId,
															threadId: thread.id,
															read: true,
														})
													}
												>
													Mark read
												</Button>
											)}
											<Button
												variant="ghost"
												size="sm"
												disabled={mark.isPending}
												onClick={() =>
													mark.mutate({
														tediId,
														threadId: thread.id,
														archived: thread.status !== "archived",
													})
												}
											>
												{thread.status === "archived" ? "Unarchive" : "Archive"}
											</Button>
											<Button
												variant="ghost"
												size="sm"
												disabled={mark.isPending}
												onClick={() =>
													mark.mutate({
														tediId,
														threadId: thread.id,
														spam: thread.status !== "spam",
													})
												}
											>
												{thread.status === "spam" ? "Not spam" : "Mark spam"}
											</Button>
										</div>
										{expanded && (
											<ThreadMessages tediId={tediId} threadId={thread.id} />
										)}
									</Surface>
								</li>
							);
						})}
					</ul>
				)}
			</CardContent>
		</Card>
	);
}

// ---------------------------------------------------------------------------
// Surface
// ---------------------------------------------------------------------------

export function TediMailbox({ tediId }: { tediId: string }) {
	const tedi = useQuery(tediDetailQueryOptions(tediId));
	const addresses = useQuery(tediEmailAddressesQueryOptions(tediId));
	const canManageTrusted = useCanManageTrustedRecipients();

	const rows = addresses.data?.addresses ?? [];
	const policyAddress =
		rows.find((row) => row.kind === "primary") ?? rows[0] ?? null;

	return (
		<div className="space-y-4" data-testid="tedi-mailbox">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Email</SectionTitle>
					<SectionDescription>
						This tedi's addresses, who may write to it, and recent mail.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{tedi.isError && (
				<LoadError
					title="Tedi details are unavailable"
					error={tedi.error}
					onRetry={() => void tedi.refetch()}
					retrying={tedi.isFetching}
					className="[overflow-wrap:anywhere]"
				/>
			)}
			{addresses.isPending && <ListSkeleton rows={2} rowClassName="h-24" />}
			{addresses.isError && (
				<LoadError
					title="Email could not be loaded"
					error={addresses.error}
					onRetry={() => void addresses.refetch()}
					retrying={addresses.isFetching}
					className="[overflow-wrap:anywhere]"
				/>
			)}
			{addresses.isSuccess && rows.length === 0 && tedi.isPending && (
				<ListSkeleton rows={1} rowClassName="h-24" />
			)}
			{(rows.length > 0 || (addresses.isSuccess && tedi.data)) && (
				<AddressCard
					key={`addresses:${tediId}`}
					tediId={tediId}
					slug={tedi.data?.slug ?? null}
					addresses={rows}
				/>
			)}
			{policyAddress && (
				<SenderPolicyCard
					key={`policy:${tediId}`}
					tediId={tediId}
					address={policyAddress}
				/>
			)}
			{canManageTrusted && (
				<TrustedRecipientsCard key={`trusted:${tediId}`} tediId={tediId} />
			)}
			{rows.length > 0 && <InboxCard key={`inbox:${tediId}`} tediId={tediId} />}
		</div>
	);
}
