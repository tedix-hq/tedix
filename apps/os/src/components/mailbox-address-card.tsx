import { useCanManageTedis } from "@/lib/tedi-permissions";
import { Collection } from "@/components/kumo/page";
import { SettingsRecordRow } from "@/components/settings-record-row";
import { EnvelopeSimple, Plus, Trash } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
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
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { sentenceCase } from "@/lib/format";

type EmailAddress = Awaited<
	ReturnType<typeof osApi.tediEmail.listAddresses>
>["addresses"][number];

export const TEDI_EMAIL_DOMAIN = "tedix.tech";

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

/** A plus tag is the `tag` in `{slug}+{tag}@tedix.tech`: lowercase, no spaces or `@`. */
function normalizePlusTag(tag: string): string | null {
	const value = tag.trim().toLowerCase();
	return /^[a-z0-9._-]{1,64}$/.test(value) ? value : null;
}

export const ADDRESS_STATUS_VARIANTS: Record<
	EmailAddress["status"],
	BadgeVariant
> = { active: "success", paused: "warning", reserved: "outline" };

export function formatRecipient(
	recipient: { email: string; name?: string | null } | null | undefined,
): string {
	if (!recipient) return "No sender listed";
	return recipient.name
		? `${recipient.name} <${recipient.email}>`
		: recipient.email;
}

export function AddressCard({
	tediId,
	slug,
	addresses,
}: {
	tediId: string;
	slug: string | null;
	addresses: EmailAddress[];
}) {
	const canManage = useCanManageTedis();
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
	const enableMailbox = canManage && (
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
	);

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
								{!canManage
									? "Ask an organization owner or admin to give this tedi an email address."
									: primaryAddress
										? `Enabling creates and activates ${primaryAddress}.`
										: "The tedi needs a slug before a mailbox can be enabled."}
							</EmptyDescription>
						</EmptyHeader>
						{enableMailbox}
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
								canManage && (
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
														status:
															row.status === "paused" ? "active" : "paused",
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
								)
							}
						/>
					))}
				</Collection>

				{!primary && enableMailbox}
				{canManage && primary && slug && (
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
