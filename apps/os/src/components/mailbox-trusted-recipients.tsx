import { Collection } from "@/components/kumo/page";
import { SettingsRecordRow } from "@/components/settings-record-row";
import { Trash } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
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
import { Button } from "@/components/kumo/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { ListSkeleton } from "@/components/list-skeleton";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { tediEmailTrustedRecipientsQueryOptions } from "@/lib/query-options/tedis";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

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
					<div className="grid min-w-0 flex-1 gap-1.5">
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
						className="mt-[calc(1lh+0.375rem)] type-tedix-body"
						disabled={add.isPending || value.trim() === ""}
					>
						Trust address
					</Button>
				</form>
			</CardContent>
		</Card>
	);
}
