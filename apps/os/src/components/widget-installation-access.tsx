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
	allowed: "This user can use the assistant.",
	installation_paused: "This installation is paused.",
	access_disabled: "Assistant access is off for this business.",
	user_required: "A signed-in user is required.",
	user_excluded: "This user is explicitly excluded.",
	user_not_selected: "This user is not in the selected audience.",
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
						? "Access on"
						: "Access off"}
				</Badge>
				{row.status === "paused" && (
					<p>
						This installation is paused by the platform. Enabling its audience
						will not resume the installation.
					</p>
				)}
				<Switch
					label="Allow embedded assistant"
					aria-label={`Assistant access for business ${row.externalTenantId}`}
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
							aria-label={`User audience for business ${row.externalTenantId}`}
						>
							<SelectValue>
								{draft.users === "all"
									? "All authenticated users"
									: "Selected users"}
							</SelectValue>
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="all">All authenticated users</SelectItem>
							<SelectItem value="selected">Selected users</SelectItem>
						</SelectContent>
					</Select>
				</div>
				{draft.users === "selected" && (
					<WidgetAudiencePicker
						label="Included people"
						installationId={row.installationId}
						selected={parseIds(allowedText)}
						onChange={(ids) => setAllowedText(ids.join("\n"))}
					/>
				)}
				<WidgetAudiencePicker
					label="Excluded people"
					installationId={row.installationId}
					selected={parseIds(deniedText)}
					onChange={(ids) => setDeniedText(ids.join("\n"))}
				/>
				<Collapsible>
					<CollapsibleDefaultTrigger>
						Advanced: manage stable user IDs
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<div className="grid gap-2 pt-2">
							<p>
								For people not yet identified by your application. Excluded
								people cannot use the assistant, even if included above.
							</p>
							<Label htmlFor={`${id}-included`}>Included IDs</Label>
							<Textarea
								id={`${id}-included`}
								aria-label="Advanced included user IDs"
								value={allowedText}
								onChange={(event) => setAllowedText(event.target.value)}
							/>
							<Label htmlFor={`${id}-excluded`}>Excluded IDs</Label>
							<Textarea
								id={`${id}-excluded`}
								aria-label="Advanced excluded user IDs"
								value={deniedText}
								onChange={(event) => setDeniedText(event.target.value)}
							/>
						</div>
					</CollapsibleDefaultContent>
				</Collapsible>
				<section aria-label="Draft audience preview" className="grid gap-2">
					<Text as="h3" role="section" weight="semibold" tone="strong">
						Preview before saving
					</Text>
					{contacts.isError && (
						<LoadError
							title="Contact preview is unavailable"
							help="Saved selections are preserved. Try again in a moment."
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
						of {users.length} people in this sample would have access.
					</p>
					<p className="type-tedix-caption text-kumo-subtle">
						Previewing up to 50 saved contacts. Search included or excluded
						people above to find other customers.
					</p>
					<Collapsible>
						<CollapsibleDefaultTrigger>
							View matching people
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent>
							<div className="grid gap-1 pt-2">
								{users.map((user) => (
									<p key={user.hostUserId}>
										{user.name || user.email || `User ${user.hostUserId}`} ·{" "}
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
											? "Allowed"
											: "Not allowed"}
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
					{save.isPending ? "Saving…" : "Save access settings"}
				</Button>
				{save.isError && (
					<Alert variant="destructive">
						<AlertDescription>
							{errorMessage(save.error, "Access settings could not be saved.")}
						</AlertDescription>
					</Alert>
				)}
				<p className="type-tedix-caption text-kumo-subtle">
					{row.revision
						? row.updatedAt
							? `Saved · ${formatDateTime(new Date(row.updatedAt))}`
							: "Saved"
						: "No audience restrictions saved"}
				</p>
				<div className="grid gap-2">
					<Label htmlFor={`${id}-test-user`}>
						Test a user against saved settings
					</Label>
					<Input
						id={`${id}-test-user`}
						aria-label={`Test user ID for business ${row.externalTenantId}`}
						value={user}
						onChange={(event) => {
							setUser(event.target.value);
							preview.reset();
						}}
						placeholder="User ID"
					/>
				</div>
				<Button
					className="w-fit"
					variant="secondary"
					disabled={!user.trim() || preview.isPending}
					onClick={() => preview.mutate()}
				>
					Test access
				</Button>
				{preview.data && (
					<Text as="p" role="label" tone="secondary" aria-live="polite">
						{preview.data.allowed ? "Allowed" : "Denied"}:{" "}
						{reasons[preview.data.reason]} Checked against saved settings.
					</Text>
				)}
				{preview.isError && (
					<Alert variant="destructive">
						<AlertDescription>
							{errorMessage(preview.error, "The preview could not be loaded.")}
						</AlertDescription>
					</Alert>
				)}
			</CardContent>
		</Card>
	);
}
