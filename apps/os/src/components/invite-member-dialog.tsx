import type {
	Member,
	MemberRole,
} from "@tedix/api-contract/schemas/organization";
import { useMutation } from "@tanstack/react-query";
import {
	useId,
	useState,
	type ClipboardEvent,
	type ComponentPropsWithoutRef,
	type KeyboardEvent,
} from "react";
import * as z from "zod";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import {
	MANAGEABLE_ROLES,
	roleDescription,
	roleLabel,
} from "@/components/team-member-cells";
import { Button } from "@/components/kumo/button";
import { Combobox } from "@/components/kumo/combobox";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Label } from "@/components/kumo/label";
import { errorMessage } from "@/lib/orpc-error";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";

/** One sent invitation and the link the invited person can also open. */
export interface SentInvitation {
	data: Member;
	inviteUrl?: string;
}

const MAX_INVITE_RECIPIENTS = 20;

const inviteEmailSchema = z.email("Enter a valid email address.");

/** Split pasted or typed recipient text without silently dropping invalid entries. */
function parseInviteRecipients(
	value: string,
	existing: readonly string[] = [],
): {
	recipients: string[];
	invalid: string[];
	overflow: number;
	unresolved: string[];
} {
	const recipients = [...existing];
	const known = new Set(existing);
	const invalid: string[] = [];
	const unresolved: string[] = [];
	let overflow = 0;
	for (const token of value.split(/[\s,;]+/)) {
		const email = token.trim().toLowerCase();
		if (!email || known.has(email)) continue;
		if (!inviteEmailSchema.safeParse(email).success) {
			invalid.push(token.trim());
			unresolved.push(token.trim());
			continue;
		}
		if (recipients.length >= MAX_INVITE_RECIPIENTS) {
			overflow += 1;
			unresolved.push(token.trim());
			continue;
		}
		known.add(email);
		recipients.push(email);
	}
	return { recipients, invalid, overflow, unresolved };
}

async function inviteRecipientsSequentially(
	emails: readonly string[],
	invite: (email: string) => Promise<SentInvitation>,
): Promise<{ invited: SentInvitation[]; errors: Record<string, string> }> {
	const invited: SentInvitation[] = [];
	const errors: Record<string, string> = {};
	for (const email of emails) {
		try {
			invited.push(await invite(email));
		} catch (error) {
			const detail = errorMessage(error, "The request did not complete.");
			errors[email] =
				`Unable to confirm this invitation. ${detail} Check the refreshed member list before retrying.`;
		}
	}
	return { invited, errors };
}

export function InviteMemberDialog({
	open,
	organizationId,
	onSettled,
	onCancel,
}: {
	open: boolean;
	organizationId: string;
	onSettled: (invited: SentInvitation[]) => void | Promise<void>;
	onCancel: () => void;
}) {
	const formId = useId();
	const [draft, setDraft] = useState("");
	const [recipients, setRecipients] = useState<string[]>([]);
	const [role, setRole] = useState<Exclude<MemberRole, "owner">>("member");
	const [recipientErrors, setRecipientErrors] = useState<
		Record<string, string>
	>({});
	const [composerError, setComposerError] = useState<string | null>(null);

	const stage = (value: string): boolean => {
		const parsed = parseInviteRecipients(value, recipients);
		setRecipients(parsed.recipients);
		setDraft(parsed.unresolved.join(", "));
		if (parsed.invalid.length > 0) {
			setComposerError(
				`Check ${parsed.invalid.length === 1 ? "this address" : "these addresses"}: ${parsed.invalid.join(", ")}`,
			);
			return false;
		}
		if (parsed.overflow > 0) {
			setComposerError(
				`You can invite up to ${MAX_INVITE_RECIPIENTS} people at once.`,
			);
			return false;
		}
		setComposerError(null);
		return true;
	};

	const inviteMutation = useMutation({
		mutationFn: (emails: string[]) =>
			inviteRecipientsSequentially(emails, (email) =>
				osApi.members.inviteMember({ organizationId, email, role }),
			),
		onSuccess: async ({ invited, errors }) => {
			setRecipientErrors(errors);
			setRecipients((current) => current.filter((email) => email in errors));
			await onSettled(invited);
			if (Object.keys(errors).length === 0) onCancel();
		},
	});
	const submit = () => {
		const before = recipients;
		if (draft.trim() && !stage(draft)) return;
		const next = draft.trim()
			? parseInviteRecipients(draft, before).recipients
			: before;
		if (next.length === 0) {
			setComposerError("Add at least one email address.");
			return;
		}
		setRecipientErrors({});
		inviteMutation.mutate(next);
	};
	const handleComposerKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.nativeEvent.isComposing) return;
		if (event.key === "Enter" || event.key === "," || event.key === ";") {
			event.preventDefault();
			stage(draft);
		}
	};
	const handleComposerPaste = (event: ClipboardEvent<HTMLInputElement>) => {
		const pasted = event.clipboardData.getData("text");
		if (!/[\s,;]/.test(pasted)) return;
		event.preventDefault();
		const start = event.currentTarget.selectionStart ?? draft.length;
		const end = event.currentTarget.selectionEnd ?? start;
		stage(`${draft.slice(0, start)}${pasted}${draft.slice(end)}`);
	};
	const pending = inviteMutation.isPending;
	const recipientCount = parseInviteRecipients(draft, recipients).recipients
		.length;
	// Kumo forwards native input props here, but its public type lists only
	// the accessibility props for the label and description.
	const recipientInputProps = {
		id: "invite-recipients",
		autoComplete: "email",
		"aria-describedby": composerError
			? "invite-recipients-help invite-recipients-error"
			: "invite-recipients-help",
		"aria-errormessage": composerError ? "invite-recipients-error" : undefined,
		"aria-invalid": composerError ? true : undefined,
		disabled: pending || recipients.length >= MAX_INVITE_RECIPIENTS,
		onKeyDown: handleComposerKeyDown,
		onPaste: handleComposerPaste,
	} satisfies ComponentPropsWithoutRef<"input">;

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => !next && !pending && onCancel()}
			onOpenChangeComplete={(next) => {
				if (next) return;
				setDraft("");
				setRecipients([]);
				setRole("member");
				setRecipientErrors({});
				setComposerError(null);
				inviteMutation.reset();
			}}
		>
			<DialogContent showCloseButton={false}>
				<DialogHeader>
					<DialogTitle>Invite members</DialogTitle>
					<DialogDescription>
						Everyone in this invitation gets the same role. Send a separate
						invitation for each role you want to assign.
					</DialogDescription>
				</DialogHeader>
				<DialogBody>
					<form
						className="space-y-4"
						id={formId}
						onSubmit={(event) => {
							event.preventDefault();
							submit();
						}}
					>
						<div className="grid gap-2">
							<Label htmlFor="invite-recipients">Email addresses</Label>
							<Combobox<string, true>
								multiple
								open={false}
								disabled={pending}
								value={recipients}
								onValueChange={(next, details) => {
									if (pending || details.reason === "escape-key") return;
									setRecipients(next);
									setRecipientErrors((current) =>
										Object.fromEntries(
											Object.entries(current).filter(([email]) =>
												next.includes(email),
											),
										),
									);
								}}
								inputValue={draft}
								onInputValueChange={(text, details) => {
									if (details.reason !== "input-change") return;
									setDraft(text);
									setComposerError(null);
								}}
							>
								<Combobox.TriggerMultipleWithInput
									{...recipientInputProps}
									placeholder="name@company.com"
									value={recipients}
									renderItem={(email: string) => (
										<Combobox.Chip key={email} removeLabel={`Remove ${email}`}>
											<Text
												as="span"
												tone={recipientErrors[email] ? "error" : undefined}
											>
												{email}
											</Text>
										</Combobox.Chip>
									)}
								/>
							</Combobox>
							<Text
								as="p"
								id="invite-recipients-help"
								role="label"
								tone="secondary"
								className="m-0"
							>
								Up to {MAX_INVITE_RECIPIENTS} addresses, separated by commas or
								new lines.
							</Text>
						</div>
						<div className="grid gap-2">
							<Label htmlFor="invite-role">Role</Label>
							<Select
								value={role}
								onValueChange={(value) =>
									setRole(value as Exclude<MemberRole, "owner">)
								}
								disabled={pending}
							>
								<SelectTrigger
									id="invite-role"
									aria-describedby="invite-role-impact"
								>
									<SelectValue>{roleLabel(role)}</SelectValue>
								</SelectTrigger>
								<SelectContent>
									{MANAGEABLE_ROLES.map((option) => (
										<SelectItem key={option} value={option}>
											{roleLabel(option)}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
							<Text
								as="p"
								id="invite-role-impact"
								role="label"
								tone="secondary"
								className="m-0"
							>
								{roleDescription(role)}
							</Text>
						</div>
						{composerError ? (
							<Alert variant="destructive">
								<AlertTitle>Check the recipients</AlertTitle>
								<AlertDescription id="invite-recipients-error">
									{composerError}
								</AlertDescription>
							</Alert>
						) : null}
						{Object.entries(recipientErrors).map(([email, message]) => (
							<Alert key={email} variant="destructive">
								<AlertTitle>{`Invitation not confirmed for ${email}`}</AlertTitle>
								<AlertDescription>{message}</AlertDescription>
							</Alert>
						))}
						{inviteMutation.isError ? (
							<Alert
								variant="destructive"
								description={errorMessage(
									inviteMutation.error,
									"Invitations were sent but the member list could not be refreshed.",
								)}
							/>
						) : null}
					</form>
				</DialogBody>
				<DialogFooter>
					<Button
						disabled={pending}
						onClick={onCancel}
						type="button"
						variant="outline"
					>
						Cancel
					</Button>
					<Button disabled={pending} form={formId} type="submit">
						{pending
							? "Sending…"
							: recipientCount > 1
								? `Send ${recipientCount} invitations`
								: "Send invitation"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
