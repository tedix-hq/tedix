import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Objective } from "@tedix/api-contract/contracts/tedi-objectives";
import { useRef, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { KumoSelect } from "@/components/kumo/select";
import { Textarea } from "@/components/kumo/textarea";
import { errorMessage } from "@/lib/orpc-error";
import {
	goalCreateMutationOptions,
	goalDeleteMutationOptions,
	goalUpdateMutationOptions,
} from "@/lib/query-options/work";
import { osQueryKeys } from "@/lib/os-query-options";

/** The statuses a person sets in the form; retirement is a separate action. */
const GOAL_STATUS_CHOICES = [
	{ value: "active", label: "Active" },
	{ value: "paused", label: "Paused" },
	{ value: "completed", label: "Completed" },
] as const;

type GoalStatusChoice = (typeof GOAL_STATUS_CHOICES)[number]["value"];

export function goalOwnerValue(goal: Objective) {
	return `${goal.accountableOwnerType}:${goal.accountableOwnerId}`;
}

function useRefreshGoals() {
	const queryClient = useQueryClient();
	return () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: osQueryKeys.goals() }),
			queryClient.invalidateQueries({ queryKey: osQueryKeys.projects() }),
		]);
}

/** Creates a goal when `goal` is absent and edits it otherwise. */
export function GoalFormDialog({
	organizationId,
	goal,
	ownerPicker,
	onClose,
}: {
	organizationId: string;
	goal?: Objective;
	ownerPicker?: {
		options: { value: string; label: string }[];
		currentLabel: string;
		loading: boolean;
		error: boolean;
		retry: () => void;
	};
	onClose: () => void;
}) {
	const refresh = useRefreshGoals();
	const currentOwner = goal ? goalOwnerValue(goal) : "";
	const [owner, setOwner] = useState(currentOwner);
	const ownerOptions = ownerPicker?.options ?? [];
	const ownerChanged = Boolean(ownerPicker) && owner !== currentOwner;
	const [title, setTitle] = useState(goal?.title ?? "");
	const [successCriteria, setSuccessCriteria] = useState(
		goal?.successCriteria ?? "",
	);
	const [status, setStatus] = useState<GoalStatusChoice>(
		goal?.status === "paused" || goal?.status === "completed"
			? goal.status
			: "active",
	);
	const submitted = useRef(false);
	const callbacks = {
		onSuccess: async () => {
			await refresh();
			onClose();
		},
		onError: () => {
			submitted.current = false;
		},
	};
	const create = useMutation({ ...goalCreateMutationOptions(), ...callbacks });
	const update = useMutation({ ...goalUpdateMutationOptions(), ...callbacks });
	const write = goal ? update : create;
	const cleanTitle = title.trim();
	const cleanCriteria = successCriteria.trim();
	const submit = () => {
		if (!cleanTitle || submitted.current) return;
		submitted.current = true;
		if (goal)
			update.mutate({
				id: goal.id,
				title: cleanTitle,
				successCriteria: cleanCriteria,
				status,
				...(ownerChanged
					? {
							accountableOwnerType: owner.startsWith("tedi:") ? "tedi" : "user",
							accountableOwnerId: owner.slice(owner.indexOf(":") + 1),
						}
					: {}),
			});
		else
			create.mutate({
				orgId: organizationId,
				title: cleanTitle,
				...(cleanCriteria ? { successCriteria: cleanCriteria } : {}),
			});
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !write.isPending) onClose();
			}}
		>
			<DialogContent showCloseButton={!write.isPending}>
				<DialogHeader>
					<DialogTitle>{goal ? "Edit goal" : "New goal"}</DialogTitle>
					<DialogDescription>
						{goal
							? "Update what the goal is, what success means, or how it’s going."
							: "Describe the success that projects and work groups serve. You are the accountable owner."}
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						submit();
					}}
				>
					<div className="grid gap-2">
						<Label htmlFor="goal-title">Title</Label>
						<Input
							id="goal-title"
							aria-label="Title"
							value={title}
							onChange={(event) => setTitle(event.target.value)}
							maxLength={500}
							disabled={write.isPending}
							autoFocus
						/>
					</div>
					<div className="grid gap-2">
						<Label htmlFor="goal-success">Success criteria</Label>
						<Textarea
							id="goal-success"
							aria-label="Success criteria"
							aria-describedby="goal-success-help"
							value={successCriteria}
							onChange={(event) => setSuccessCriteria(event.target.value)}
							maxLength={5000}
							disabled={write.isPending}
						/>
						<p
							id="goal-success-help"
							className="type-tedix-caption text-kumo-subtle"
						>
							Include the target, when it’s due, and where you’ll get the
							number. For example: Hold 12 customer interviews by March 31,
							counted in the interview log.
						</p>
					</div>
					{goal && ownerPicker && (
						<div className="grid min-w-0 gap-2">
							<KumoSelect
								id="goal-owner"
								label="Owner"
								value={owner}
								items={
									ownerOptions.some(({ value }) => value === currentOwner)
										? ownerOptions
										: [
												{
													value: currentOwner,
													label: ownerPicker.currentLabel,
												},
												...ownerOptions,
											]
								}
								onValueChange={(value) => {
									if (value) setOwner(value);
								}}
								disabled={write.isPending}
							/>
							{ownerPicker.error ? (
								<Button
									type="button"
									variant="outline"
									onClick={ownerPicker.retry}
								>
									Retry loading owners
								</Button>
							) : ownerPicker.loading ? (
								<p
									role="status"
									className="type-tedix-caption text-kumo-subtle"
								>
									Loading owners…
								</p>
							) : null}
						</div>
					)}
					{goal && (
						<KumoSelect
							id="goal-status"
							label="Status"
							value={status}
							items={GOAL_STATUS_CHOICES.map(({ value, label }) => ({
								value,
								label,
							}))}
							onValueChange={(value) => {
								if (value) setStatus(value);
							}}
							disabled={write.isPending}
						/>
					)}
					{write.isError && (
						<Alert variant="destructive">
							<AlertTitle>
								{goal ? "Goal not saved" : "Goal not created"}
							</AlertTitle>
							<AlertDescription>{errorMessage(write.error)}</AlertDescription>
						</Alert>
					)}
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							disabled={write.isPending}
							onClick={onClose}
						>
							Cancel
						</Button>
						<Button
							type="submit"
							loading={write.isPending}
							disabled={!cleanTitle}
						>
							{goal ? "Save goal" : "Create goal"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

export function RetireGoalDialog({
	goal,
	onClose,
}: {
	goal: Objective;
	onClose: () => void;
}) {
	const refresh = useRefreshGoals();
	const submitted = useRef(false);
	const remove = useMutation({
		...goalDeleteMutationOptions(),
		onSuccess: async () => {
			await refresh();
			onClose();
		},
		onError: () => {
			submitted.current = false;
		},
	});
	return (
		<ConfirmDialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title="Retire this goal?"
			description={`“${goal.title}” moves to Retired goals and is marked Failed. Its projects and work groups keep their history.`}
			confirmLabel="Retire goal"
			pendingLabel="Retiring…"
			retryLabel="Try again"
			destructive
			isPending={remove.isPending}
			error={remove.error}
			onConfirm={() => {
				if (submitted.current) return;
				submitted.current = true;
				remove.mutate({ id: goal.id });
			}}
		/>
	);
}
