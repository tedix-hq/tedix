import { errorMessage } from "@/lib/orpc-error";
import { formatDateTime } from "@/lib/time";
import { WidgetTediSelection } from "@/components/widget-tedi-selection";
import { WidgetAudiencePicker } from "@/components/widget-audience-picker";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { z } from "zod";
import {
	evaluateEmbeddedWidgetAccess,
	type EmbeddedWidgetAccessConfigurationSchema,
	type EmbeddedWidgetAccessPolicy,
} from "@tedix/api-contract/schemas/embedded-widget-access";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { LoadError, Alert, AlertDescription } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";

type Configuration = z.infer<typeof EmbeddedWidgetAccessConfigurationSchema>;
const reasons: Record<string, string> = {
	allowed: "This person can use the assistant.",
	installation_paused: "The assistant is paused for this business.",
	access_disabled: "The assistant is turned off for this business.",
	user_required: "The person must be signed in.",
	user_excluded: "This person is on the list of people who cannot use it.",
	user_not_selected: "This person is not among the people you chose.",
};

export function InstallationAccess({
	row,
	companyName,
}: {
	row: Configuration;
	companyName: string | null;
}) {
	const contacts = useQuery(
		osQuery.tedis.listWidgetContacts.queryOptions({
			input: {
				kind: "people",
				installationId: row.installationId,
				offset: 0,
				limit: 50,
			},
		}),
	);
	const users = contacts.data?.people ?? [];
	const id = `access-${row.installationId}`;
	const client = useQueryClient();
	const [draft, setDraft] = useState<EmbeddedWidgetAccessPolicy>(row.policy);
	const [allowedText, setAllowedText] = useState(
		row.policy.allowedUserIds.join("\n"),
	);
	const [deniedText, setDeniedText] = useState(
		row.policy.deniedUserIds.join("\n"),
	);
	const [user, setUser] = useState("");
	const parseIds = (text: string) => [
		...new Set(
			text
				.split(/[\n,]/)
				.map((id) => id.trim())
				.filter(Boolean),
		),
	];
	const save = useMutation({
		mutationFn: () =>
			osApi.tedis.updateWidgetAccessConfiguration({
				installationId: row.installationId,
				expectedRevision: row.revision,
				policy: {
					...draft,
					allowedUserIds: parseIds(allowedText),
					deniedUserIds: parseIds(deniedText),
				},
			}),
		onSuccess: async () => {
			await client.invalidateQueries({
				queryKey: osQuery.tedis.listWidgetAccessConfigurations.queryOptions({
					input: {},
				}).queryKey,
			});
		},
	});
	const preview = useMutation({
		mutationFn: () =>
			osApi.tedis.previewWidgetAccess({
				installationId: row.installationId,
				hostUserId: user.trim(),
			}),
	});
	return (
		<Card>
			<CardHeader>
				<CardTitle>
					{companyName || row.businessName || `Company ${row.externalTenantId}`}
				</CardTitle>
				<CardDescription>{row.allowedOrigin}</CardDescription>
			</CardHeader>
			<CardContent className="grid gap-4">
				<WidgetTediSelection
					disabled={save.isPending}
					value={draft.tediSelection ?? row.tediSelection}
					tedis={row.availableTedis ?? []}
					onChange={(selection) =>
						setDraft({
							...draft,
							tediSelection: selection ?? row.tediSelection,
						})
					}
				/>
				<Badge
					variant={
						row.policy.enabled && row.status === "active"
							? "primary"
							: "secondary"
					}
				>
					{row.policy.enabled && row.status === "active"
						? "Assistant on"
						: "Assistant off"}
				</Badge>
				{row.status === "paused" && (
					<p>
						Tedix has paused the assistant for this business. Changing who can
						use it here will not turn it back on.
					</p>
				)}
				<Switch
					label="Let people use the assistant"
					aria-label={`Let people use the assistant at business ${row.externalTenantId}`}
					checked={draft.enabled}
					onCheckedChange={(enabled) => setDraft({ ...draft, enabled })}
				/>
				<div className="grid gap-2">
					<Label htmlFor={`${id}-users`}>Who can use it?</Label>
					<Select
						value={draft.users}
						onValueChange={(users) =>
							setDraft({ ...draft, users: users as "all" | "selected" })
						}
					>
						<SelectTrigger
							id={`${id}-users`}
							aria-label={`Who can use the assistant at business ${row.externalTenantId}`}
						>
							<SelectValue>
								{draft.users === "all"
									? "Everyone who is signed in"
									: "Only the people I choose"}
							</SelectValue>
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="all">Everyone who is signed in</SelectItem>
							<SelectItem value="selected">Only the people I choose</SelectItem>
						</SelectContent>
					</Select>
				</div>
				{draft.users === "selected" && (
					<WidgetAudiencePicker
						label="People who can use it"
						installationId={row.installationId}
						selected={parseIds(allowedText)}
						onChange={(ids) => setAllowedText(ids.join("\n"))}
					/>
				)}
				<WidgetAudiencePicker
					label="People who cannot use it"
					installationId={row.installationId}
					selected={parseIds(deniedText)}
					onChange={(ids) => setDeniedText(ids.join("\n"))}
				/>
				<Collapsible>
					<CollapsibleDefaultTrigger>
						Advanced: add people by their ID
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<div className="grid gap-2 pt-2">
							<p>
								For people your application has not told Tedix about yet. Enter
								the ID your application uses for each person, one per line. A
								person on the second list cannot use the assistant, even if they
								are also on the first.
							</p>
							<Label htmlFor={`${id}-included`}>
								IDs of people who can use it
							</Label>
							<Textarea
								id={`${id}-included`}
								aria-label="IDs of people who can use it"
								value={allowedText}
								onChange={(event) => setAllowedText(event.target.value)}
							/>
							<Label htmlFor={`${id}-excluded`}>
								IDs of people who cannot use it
							</Label>
							<Textarea
								id={`${id}-excluded`}
								aria-label="IDs of people who cannot use it"
								value={deniedText}
								onChange={(event) => setDeniedText(event.target.value)}
							/>
						</div>
					</CollapsibleDefaultContent>
				</Collapsible>
				<section aria-label="Preview before saving" className="grid gap-2">
					<Text as="h3" role="section" weight="semibold" tone="strong">
						Preview before saving
					</Text>
					{contacts.isError && (
						<LoadError
							title="Could not load people for the preview"
							help="Your choices are kept. Try again in a moment."
							error={contacts.error}
							onRetry={() => {
								void contacts.refetch();
							}}
							retrying={contacts.isFetching}
						/>
					)}
					<p>
						{
							users.filter(
								(user) =>
									evaluateEmbeddedWidgetAccess(
										{
											...row,
											policy: {
												...draft,
												allowedUserIds: parseIds(allowedText),
												deniedUserIds: parseIds(deniedText),
											},
										},
										user.hostUserId,
									).allowed,
							).length
						}{" "}
						of the {users.length} people checked could use the assistant.
					</p>
					<p className="type-tedix-caption text-kumo-subtle">
						The preview checks up to 50 people Tedix already knows. Search in
						the lists above to find anyone else.
					</p>
					<Collapsible>
						<CollapsibleDefaultTrigger>
							Show the people checked
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent>
							<div className="grid gap-1 pt-2">
								{users.map((user) => (
									<p key={user.hostUserId}>
										{user.name || user.email || `Person ${user.hostUserId}`} ·{" "}
										{evaluateEmbeddedWidgetAccess(
											{
												...row,
												policy: {
													...draft,
													allowedUserIds: parseIds(allowedText),
													deniedUserIds: parseIds(deniedText),
												},
											},
											user.hostUserId,
										).allowed
											? "Can use it"
											: "Cannot use it"}
									</p>
								))}
							</div>
						</CollapsibleDefaultContent>
					</Collapsible>
				</section>

				<Button
					className="w-fit"
					disabled={save.isPending}
					onClick={() => save.mutate()}
				>
					{save.isPending ? "Saving…" : "Save who can use it"}
				</Button>
				{save.isError && (
					<Alert variant="destructive">
						<AlertDescription>
							{errorMessage(
								save.error,
								"Could not save who can use the assistant. Try again.",
							)}
						</AlertDescription>
					</Alert>
				)}
				<p className="type-tedix-caption text-kumo-subtle">
					{row.revision
						? row.updatedAt
							? `Saved · ${formatDateTime(new Date(row.updatedAt))}`
							: "Saved"
						: "Nothing saved yet for this business"}
				</p>
				<div className="grid gap-2">
					<Label htmlFor={`${id}-test-user`}>
						Check one person against what is saved
					</Label>
					<Input
						id={`${id}-test-user`}
						aria-label={`ID of the person to check at business ${row.externalTenantId}`}
						value={user}
						onChange={(event) => {
							setUser(event.target.value);
							preview.reset();
						}}
						placeholder="The person's ID in your application"
					/>
				</div>
				<Button
					className="w-fit"
					variant="secondary"
					disabled={!user.trim() || preview.isPending}
					onClick={() => preview.mutate()}
				>
					Check this person
				</Button>
				{preview.data && (
					<Text as="p" role="label" tone="secondary" aria-live="polite">
						{preview.data.allowed ? "Can use it" : "Cannot use it"}:{" "}
						{reasons[preview.data.reason]} Checked against what is saved, not
						unsaved changes.
					</Text>
				)}
				{preview.isError && (
					<Alert variant="destructive">
						<AlertDescription>
							{errorMessage(
								preview.error,
								"Could not check this person. Try again.",
							)}
						</AlertDescription>
					</Alert>
				)}
			</CardContent>
		</Card>
	);
}
