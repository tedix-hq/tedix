import {
	type UseQueryResult,
	useMutation,
	useQuery,
} from "@tanstack/react-query";
import { useState } from "react";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { KumoSelect } from "@/components/kumo/select";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";

const events = {
	pull_request_opened: {
		label: "New pull request",
		providerIds: ["github", "github-pat-key"],
		field: "Repository (owner/name)",
		placeholder: "acme/website",
	},
	new_email: {
		label: "New email in Gmail Inbox",
		providerIds: ["google-gmail"],
		field: null,
		placeholder: "",
	},
	new_channel_message: {
		label: "New Slack channel message",
		providerIds: ["slack"],
		field: "Slack channel ID",
		placeholder: "C0123456789",
	},
} as const;
type EventKind = keyof typeof events;

function TriggerChoice({
	label,
	query,
	items,
	value,
	onChange,
	empty,
	disabled = false,
}: {
	label: string;
	query: Pick<
		UseQueryResult<unknown, unknown>,
		"isPending" | "isFetching" | "isError" | "error" | "refetch"
	>;
	items: { value: string; label: string }[];
	value: string | null;
	onChange: (value: string) => void;
	empty: string;
	disabled?: boolean;
}) {
	if (!disabled && query.isError) {
		return (
			<LoadError
				title={`Could not load ${label.toLowerCase()} choices`}
				error={query.error}
				onRetry={() => query.refetch()}
				retrying={query.isFetching}
			/>
		);
	}
	return (
		<KumoSelect<string>
			label={label}
			items={items}
			value={value}
			placeholder={`Choose ${label === "Account" ? "an" : "a"} ${label.toLowerCase()}`}
			loading={!disabled && query.isPending}
			disabled={disabled || items.length === 0}
			description={
				!disabled && !query.isPending && !items.length ? empty : undefined
			}
			onValueChange={(next) => onChange(next ?? "")}
		/>
	);
}

export function NewTriggerDialog({
	open,
	onClose,
	onCreated,
}: {
	open: boolean;
	onClose: () => void;
	onCreated: () => Promise<unknown>;
}) {
	const [tediId, setTediId] = useState("");
	const [event, setEvent] = useState<EventKind>("pull_request_opened");
	const [accountId, setAccountId] = useState("");
	const [skillKey, setSkillKey] = useState("");
	const [target, setTarget] = useState("");
	const spec = events[event];
	const tedis = useQuery(
		osQuery.tedis.list.queryOptions({ input: { limit: 100 }, enabled: open }),
	);
	const tedi = tedis.data?.data.find((row) => row.id === tediId);
	const skills = useQuery({
		...osQuery.skills.listByOrg.queryOptions({
			input: { tediId, limit: 100, summary: true, excludeDrafts: true },
		}),
		enabled: open && !!tedi,
	});
	const accounts = useQuery(
		osQuery.connections.getConnectionsOverview.queryOptions({
			input: { scope: "organization" },
			enabled: open,
		}),
	);
	const choices = (accounts.data?.rows ?? []).filter(
		(row) =>
			row.connectionInstanceId &&
			(spec.providerIds as readonly string[]).includes(row.provider.appId),
	);
	const workflows = skills.data?.entries ?? [];
	const account = choices.find((row) => row.connectionInstanceId === accountId);
	const skill = workflows.find((entry) => entry.id === skillKey);
	const create = useMutation({
		mutationFn: async () => {
			if (!tedi || !account?.connectionInstanceId || !skill)
				throw new Error("Choose a tedi, an account and a workflow.");
			const base = {
				tediId,
				skillId: skill.id,
				skillRevision: skill.revision,
				connectionInstanceId: account.connectionInstanceId,
			};
			if (event === "pull_request_opened")
				return osApi.tedis.createEventTrigger({
					...base,
					event,
					providerId:
						account.provider.appId === "github-pat-key"
							? "github-pat-key"
							: "github",
					repository: target.trim(),
				});
			if (event === "new_channel_message")
				return osApi.tedis.createEventTrigger({
					...base,
					event,
					channelId: target.trim(),
				});
			return osApi.tedis.createEventTrigger({ ...base, event });
		},
		onSuccess: async () => {
			await onCreated();
			onClose();
		},
	});
	const ready =
		!create.isPending &&
		tedis.isSuccess &&
		accounts.isSuccess &&
		skills.isSuccess &&
		tedi &&
		account &&
		skill &&
		(spec.field === null || target.trim() !== "");
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next && !create.isPending) onClose();
			}}
			onOpenChangeComplete={(next) => {
				if (next) return;
				setTediId("");
				setEvent("pull_request_opened");
				setAccountId("");
				setSkillKey("");
				setTarget("");
				create.reset();
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Add event trigger</DialogTitle>
					<DialogDescription>
						Run a tedi workflow when an event arrives, such as a new email.
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-3"
					onSubmit={(submit) => {
						submit.preventDefault();
						if (ready) create.mutate();
					}}
				>
					<TriggerChoice
						label="Tedi"
						query={tedis}
						value={tedi?.id ?? null}
						items={(tedis.data?.data ?? []).map((row) => ({
							value: row.id,
							label: row.displayName ?? row.name,
						}))}
						empty="Add a tedi in Team before creating a trigger."
						onChange={(value) => {
							setTediId(value);
							setSkillKey("");
						}}
					/>
					<KumoSelect<EventKind>
						label="Event"
						value={event}
						items={(Object.keys(events) as EventKind[]).map((value) => ({
							value,
							label: events[value].label,
						}))}
						onValueChange={(value) => {
							if (!value) return;
							setEvent(value);
							setAccountId("");
							setTarget("");
						}}
					/>
					<TriggerChoice
						label="Account"
						query={accounts}
						value={account?.connectionInstanceId ?? null}
						items={choices.map((row) => ({
							value: row.connectionInstanceId!,
							label: `${row.provider.name} · ${row.instanceLabel ?? row.accountLabel ?? "Account"}`,
						}))}
						empty="Connect an organization account for this event in Accounts."
						onChange={setAccountId}
					/>
					{spec.field && (
						<Input
							label={spec.field}
							value={target}
							placeholder={spec.placeholder}
							onChange={(change) => setTarget(change.target.value)}
						/>
					)}
					<TriggerChoice
						label="Workflow"
						query={skills}
						value={tedi ? (skill?.id ?? null) : null}
						items={workflows.map(({ id, title }) => ({
							value: id,
							label: title,
						}))}
						disabled={!tedi}
						empty="Choose another tedi or publish a workflow for this one."
						onChange={setSkillKey}
					/>
					{create.isError ? (
						<Alert variant="warning">
							<AlertDescription>
								{errorMessage(
									create.error,
									"Could not create the trigger. Try again.",
								)}
							</AlertDescription>
						</Alert>
					) : null}
					<DialogFooter>
						<Button
							type="button"
							variant="secondary"
							disabled={create.isPending}
							onClick={onClose}
						>
							Cancel
						</Button>
						<Button
							type="submit"
							variant="default"
							disabled={!ready}
							loading={create.isPending}
						>
							Create trigger
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
