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
					This run wants to use {approval.namespace}.{approval.method} and needs
					approval first. Nothing has been lost: the run continues after the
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
					Review the request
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
					This step has not run yet, and the steps before it are kept. Reconnect
					the same account, then check it to continue.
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
	const expectedEventType = extractGateField(gate, "eventType");
	const eventType = eventTypeInput ?? expectedEventType ?? "";

	return (
		<Card size="sm">
			<CardHeader>
				<CardTitle>
					{approvalId
						? `Waiting for your answer: ${gate.name}`
						: `Waiting before it continues: ${gate.name}`}
				</CardTitle>
				<CardDescription>
					{approvalId
						? "Approve or reject this request. The run continues if you approve and stops if you reject."
						: "This step is waiting for a signal that the outside work is done. Continue the run when it is."}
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
						<Collapsible defaultOpen={!expectedEventType}>
							<CollapsibleDefaultTrigger>Advanced</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent>
								<div className="grid gap-2 pt-2">
									<label className="grid gap-1">
										<Text role="label">Signal name</Text>
										<Input
											aria-label="Signal name"
											value={eventType}
											onChange={(event) =>
												setEventTypeInput(event.target.value)
											}
										/>
									</label>
									<label className="grid gap-1">
										<Text role="label">Extra details as JSON (optional)</Text>
										<Input
											aria-label="Extra details as JSON (optional)"
											placeholder="{}"
											value={eventPayloadInput}
											onChange={(event) => {
												setEventPayloadInput(event.target.value);
												setEventPayloadError(null);
											}}
										/>
									</label>
								</div>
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
								Continue the run
							</AlertDialogTrigger>
							<AlertDialogContent>
								<AlertDialogHeader>
									<AlertDialogTitle>Continue this run?</AlertDialogTitle>
									<AlertDialogDescription>
										This sends the signal <strong>{eventType}</strong> to the
										waiting step
										{eventPayloadInput.trim() === "{}" ? (
											""
										) : (
											<>
												{" "}
												with the details <code>{eventPayloadInput}</code>
											</>
										)}
										. Send it once: sending it again can repeat the step.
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
													"Write the extra details as JSON, for example {} for none.",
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
										Send and continue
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
