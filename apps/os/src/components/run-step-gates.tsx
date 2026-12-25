import { Check, X } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import type { SkillWorkflowStep } from "@tedix/api-contract/schemas/skill-move-schemas";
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
import { Text } from "@/components/kumo/text";
import { partitionEventGates } from "@/components/run-event-gates";
import { workHref } from "@/lib/work-home-search";

type GateActions = {
	approveRun: { isPending: boolean; mutate: (id: string) => void };
	rejectRun: { isPending: boolean; mutate: (id: string) => void };
	sendEvent: {
		isPending: boolean;
		mutate: (input: { type: string; payload: Record<string, unknown> }) => void;
	};
};

export function RunStepGates({
	steps,
	approveRun,
	rejectRun,
	sendEvent,
}: GateActions & { steps: readonly SkillWorkflowStep[] }) {
	const { waiting } = partitionEventGates(steps);
	const connectionGate = waiting.find(
		(gate) => gate.connectionRecovery,
	)?.connectionRecovery;
	if (connectionGate) {
		return (
			<ConnectionRecoveryNotice
				gate={connectionGate}
				checking={sendEvent.isPending}
				onContinue={() =>
					sendEvent.mutate({ type: connectionGate.eventType, payload: {} })
				}
			/>
		);
	}
	const toolApproval = waiting.find((gate) => gate.toolApproval)?.toolApproval;
	if (toolApproval) return <ToolApprovalNotice approval={toolApproval} />;
	return waiting[0] ? (
		<RunWaitingGate
			gate={waiting[0]}
			approveRun={approveRun}
			rejectRun={rejectRun}
			sendEvent={sendEvent}
		/>
	) : null;
}

function ToolApprovalNotice({
	approval,
}: {
	approval: NonNullable<SkillWorkflowStep["toolApproval"]>;
}) {
	return (
		<Card size="sm">
			<CardHeader>
				<CardTitle>Waiting for an owner or admin</CardTitle>
				<CardDescription>
					The call to {approval.namespace}.{approval.method} has not run.
					Earlier completed calls are kept. The run continues after the
					decision.
				</CardDescription>
			</CardHeader>
			<CardContent>
				<Button
					render={
						<a
							href={workHref({
								tab: "needs-you",
								type: "approvals",
								approval: approval.approvalRequestId,
							})}
						/>
					}
				>
					Review the call
				</Button>
			</CardContent>
		</Card>
	);
}

function ConnectionRecoveryNotice({
	gate,
	checking,
	onContinue,
}: {
	gate: NonNullable<SkillWorkflowStep["connectionRecovery"]>;
	checking: boolean;
	onContinue: () => void;
}) {
	return (
		<Card size="sm">
			<CardHeader>
				<CardTitle>Reconnect the selected account</CardTitle>
				<CardDescription>
					This operation has not run. Earlier completed steps are preserved.
					Reconnect the same account, then check it before continuing.
				</CardDescription>
			</CardHeader>
			<CardContent>
				<div className="flex flex-wrap gap-2">
					<Button
						render={
							<Link
								to={
									gate.recovery.scope === "user"
										? "/account/connections"
										: "/admin/connections"
								}
							/>
						}
					>
						Open connections
					</Button>
					<Button disabled={checking} onClick={onContinue}>
						Check connection and continue
					</Button>
				</div>
			</CardContent>
		</Card>
	);
}

function extractGateField(
	step: SkillWorkflowStep,
	field: "approvalId" | "eventType",
): string | null {
	const data = step.data;
	if (!data || typeof data !== "object") return null;
	const value = (data as Record<string, unknown>)[field];
	return typeof value === "string" && value.length > 0 ? value : null;
}

function RunWaitingGate({
	gate,
	approveRun,
	rejectRun,
	sendEvent,
}: GateActions & { gate: SkillWorkflowStep }) {
	const [eventTypeInput, setEventTypeInput] = useState<string | null>(null);
	const [eventPayloadInput, setEventPayloadInput] = useState("{}");
	const [eventPayloadError, setEventPayloadError] = useState<string | null>(
		null,
	);
	// The approval comes from the gate's own record; nobody types its id.
	const approvalId = extractGateField(gate, "approvalId") ?? "";
	const eventType = eventTypeInput ?? extractGateField(gate, "eventType") ?? "";

	return (
		<Card size="sm">
			<CardHeader>
				<CardTitle>
					Waiting on {extractGateField(gate, "eventType") ?? "an event"} —{" "}
					{gate.name}
				</CardTitle>
				<CardDescription>
					{approvalId
						? "Approve or reject this request. The run continues or stops based on your answer."
						: "Send the event this step is waiting for. Most events need no extra details."}
				</CardDescription>
			</CardHeader>
			<CardContent>
				{approvalId ? (
					<div className="flex flex-wrap items-center gap-2">
						<Button
							size="sm"
							icon={<Check size={15} />}
							disabled={approvalId.length === 0 || approveRun.isPending}
							onClick={() => approveRun.mutate(approvalId)}
						>
							Approve
						</Button>
						<Button
							size="sm"
							variant="destructive"
							icon={<X size={15} />}
							disabled={approvalId.length === 0 || rejectRun.isPending}
							onClick={() => rejectRun.mutate(approvalId)}
						>
							Reject
						</Button>
					</div>
				) : (
					<div className="grid max-w-xl gap-2">
						<Input
							aria-label="Event type"
							placeholder="event type"
							value={eventType}
							onChange={(event) => setEventTypeInput(event.target.value)}
						/>
						<Collapsible>
							<CollapsibleDefaultTrigger>
								Advanced: extra event details (JSON)
							</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent>
								<Input
									aria-label="Extra event details (JSON object)"
									placeholder="{}"
									value={eventPayloadInput}
									onChange={(event) => {
										setEventPayloadInput(event.target.value);
										setEventPayloadError(null);
									}}
								/>
							</CollapsibleDefaultContent>
						</Collapsible>
						{eventPayloadError ? (
							<Text
								as="p"
								role="label"
								tone="error"
								aria-live="polite"
								className="m-0"
							>
								{eventPayloadError}
							</Text>
						) : null}
						<AlertDialog>
							<AlertDialogTrigger
								render={
									<Button
										size="sm"
										className="w-fit"
										disabled={eventType.length === 0 || sendEvent.isPending}
									/>
								}
							>
								Review event
							</AlertDialogTrigger>
							<AlertDialogContent>
								<AlertDialogHeader>
									<AlertDialogTitle>
										Send this event to the automation?
									</AlertDialogTitle>
									<AlertDialogDescription>
										The event is non-idempotent. Confirm type{" "}
										<strong>{eventType}</strong> with details{" "}
										<code>{eventPayloadInput}</code>.
									</AlertDialogDescription>
								</AlertDialogHeader>
								<AlertDialogFooter>
									<AlertDialogCancel>Go back</AlertDialogCancel>
									<AlertDialogAction
										onClick={() => {
											let parsed: unknown;
											try {
												parsed = JSON.parse(eventPayloadInput);
											} catch {
												parsed = null;
											}
											if (
												!parsed ||
												typeof parsed !== "object" ||
												Array.isArray(parsed)
											) {
												setEventPayloadError(
													"Enter the details as a JSON object.",
												);
												return;
											}
											setEventPayloadError(null);
											sendEvent.mutate({
												type: eventType,
												payload: parsed as Record<string, unknown>,
											});
										}}
									>
										Send event
									</AlertDialogAction>
								</AlertDialogFooter>
							</AlertDialogContent>
						</AlertDialog>
					</div>
				)}
			</CardContent>
		</Card>
	);
}
