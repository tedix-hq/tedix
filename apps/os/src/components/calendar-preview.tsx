import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { Text } from "@/components/kumo/text";
import type {
	BoundCalendarResource,
	Plan,
} from "./calendar-coordinator-readiness";

export function CalendarPreview({
	plan,
	resources,
}: {
	plan: Plan;
	resources: BoundCalendarResource[];
}) {
	const name = (key: string) =>
		resources.find((resource) => resource.id === key)?.name ??
		"Selected calendar";
	return (
		<Card size="sm">
			<CardHeader>
				<CardTitle>
					{plan.purpose === "compensate"
						? "Proposed undo"
						: "Proposed calendar changes"}
				</CardTitle>
				<CardDescription>
					This preview has not changed any calendar.
				</CardDescription>
			</CardHeader>
			<CardContent className="grid gap-2">
				<Text as="p">
					{plan.actions.length} proposed changes ·{" "}
					{plan.complete
						? "All selected calendars checked"
						: "Calendar checks incomplete"}
				</Text>
				{plan.conflicts.length > 0 && (
					<Alert variant="warning">
						<AlertTitle>Review needed</AlertTitle>
						<AlertDescription>
							{plan.conflicts.length} conflicts prevent safe calendar changes.
							Check account permissions or existing blockers, then refresh this
							preview.
							<Collapsible>
								<CollapsibleDefaultTrigger>
									Technical details
								</CollapsibleDefaultTrigger>
								<CollapsibleDefaultContent keepMounted>
									<ul>
										{plan.conflicts.map((conflict, index) => (
											<li key={index}>{conflict}</li>
										))}
									</ul>
								</CollapsibleDefaultContent>
							</Collapsible>
						</AlertDescription>
					</Alert>
				)}

				<ul className="m-0 grid list-none gap-2 p-0">
					{plan.actions.map((action) => (
						<li key={action.id}>
							<Text as="p">
								{action.kind === "create"
									? "Add Busy blocker"
									: action.kind === "update"
										? "Update owned blocker"
										: "Clear owned busy time"}{" "}
								· {name(action.destinationKey)}
							</Text>
							<Text as="p" tone="secondary">
								{(action.after ?? action.before)?.start} —{" "}
								{(action.after ?? action.before)?.end}
							</Text>
						</li>
					))}
				</ul>
			</CardContent>
		</Card>
	);
}
export function CalendarRemovalReceipt({
	mutations,
}: {
	mutations: readonly {
		state: string;
		removalMode?: "delete" | "release";
	}[];
}) {
	const released = mutations.filter(
		(mutation) =>
			mutation.state === "confirmed" && mutation.removalMode === "release",
	).length;
	if (released === 0) return null;
	return (
		<Text as="p" tone="secondary">
			Released busy time · {released} Outlook{" "}
			{released === 1 ? "blocker" : "blockers"}. Outlook keeps the private event
			marked as free, so it no longer blocks booking.
		</Text>
	);
}

export function CalendarUndoConfirm({
	reviewed,
	onReviewedChange,
	disabled,
	onUndo,
}: {
	reviewed: boolean;
	onReviewedChange: (reviewed: boolean) => void;
	disabled: boolean;
	onUndo: () => void;
}) {
	return (
		<div className="grid gap-2">
			<Checkbox
				aria-label="I reviewed this undo preview and understand monitoring will be disabled"
				label="I reviewed this undo preview and understand monitoring will be disabled"
				checked={reviewed}
				onCheckedChange={(value) => onReviewedChange(value === true)}
			/>
			<Button
				type="button"
				variant="outline"
				disabled={disabled || !reviewed}
				onClick={onUndo}
			>
				Undo reviewed changes and disable monitoring
			</Button>
		</div>
	);
}
