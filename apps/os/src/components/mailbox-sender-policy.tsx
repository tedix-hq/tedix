import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { EmailRoutingPolicy } from "@tedix/api-contract/schemas/tedi-email";
import { useEffect, useState } from "react";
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
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";

type EmailAddress = Awaited<
	ReturnType<typeof osApi.tediEmail.listAddresses>
>["addresses"][number];

export const DEFAULT_SPAM_THRESHOLD = 5;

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
	supportIntake: boolean | undefined;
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
		supportIntake:
			typeof raw.supportIntake === "boolean" ? raw.supportIntake : undefined,
		untrustedSenders:
			raw.untrustedSenders === "quarantine" ? "quarantine" : "deliver",
		spamThreshold:
			typeof raw.spamThreshold === "number" &&
			Number.isFinite(raw.spamThreshold)
				? raw.spamThreshold
				: DEFAULT_SPAM_THRESHOLD,
	};
}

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
			toast.success("Trusted senders saved");
		},
		onError: (error) =>
			toast.error(
				errorMessage(error, "Could not save the trusted senders. Try again."),
			),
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
				<CardTitle>Who this tedi trusts by email</CardTitle>
				<CardDescription>
					A trusted sender can ask the tedi to do anything it is able to do.
					Everyone else only gets a short reply.
				</CardDescription>
			</CardHeader>
			<CardContent>
				<form
					className="space-y-4"
					aria-label="Who this tedi trusts by email"
					onSubmit={(event) => {
						event.preventDefault();
						if (invalid.length > 0 || thresholdInvalid) return;
						// Policy-only save: status is omitted so a concurrent pause/resume
						// is never clobbered; `source` and `supportIntake` are not on this
						// form, so they are carried over because the save replaces the policy.
						const routingPolicy: EmailRoutingPolicy = {
							allowedSenders: entries,
							untrustedSenders: untrusted,
							spamThreshold: thresholdValue,
							...(stored.source ? { source: stored.source } : {}),
							...(stored.supportIntake !== undefined
								? { supportIntake: stored.supportIntake }
								: {}),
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
							One per line: an email address, or @ and a domain to trust
							everyone there. A sender is only trusted when the email is proven
							to come from that address.
						</Text>
						{invalid.length > 0 && (
							<Text
								id="mailbox-trusted-senders-error"
								role="caption"
								tone="error"
							>
								Not an email address or @domain: {invalid.join(", ")}
							</Text>
						)}
					</div>

					<div className="grid gap-4 sm:grid-cols-2">
						<div className="space-y-1">
							<Label htmlFor="mailbox-untrusted-senders">
								Email from everyone else
							</Label>
							<Select
								value={untrusted}
								items={{
									deliver: "Let the tedi send a short reply",
									quarantine: "Move to spam",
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
									aria-label="Email from everyone else"
								>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="deliver">
										Let the tedi send a short reply
									</SelectItem>
									<SelectItem value="quarantine">Move to spam</SelectItem>
								</SelectContent>
							</Select>
							<Text role="caption" tone="secondary">
								With a short reply, the tedi answers but does nothing else.
								Moved to spam, the tedi does not read the email at all.
							</Text>
						</div>
						<div className="space-y-1">
							<Label htmlFor="mailbox-spam-threshold">Spam score limit</Label>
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
								Email with a spam score at or above this number is treated as
								spam. The usual limit is {DEFAULT_SPAM_THRESHOLD}; a lower
								number is stricter.
							</Text>
							{thresholdInvalid && (
								<Text
									id="mailbox-spam-threshold-error"
									role="caption"
									tone="error"
								>
									Enter a number from 0 to 20.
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
							Save
						</Button>
					</div>
				</form>
			</CardContent>
		</Card>
	);
}
