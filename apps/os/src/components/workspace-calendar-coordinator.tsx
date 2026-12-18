import { errorMessage } from "../lib/orpc-error";
import { Label } from "@/components/kumo/label";
import { Link } from "@/components/kumo/link";
import { useEffect, useId, useState } from "react";
import {
	CalendarResourcePicker,
	calendarAccountLabel,
} from "./calendar-resource-picker";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { Checkbox } from "@/components/kumo/checkbox";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { absoluteTime } from "@/lib/time";
import { DateTimePicker } from "@/components/kumo/date-picker";
import { Input } from "@/components/kumo/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import {
	ACTIONS,
	type CalendarAction,
	actionLabels,
	type Configuration,
	type Plan,
} from "./calendar-coordinator-readiness";
import { CalendarPreview, CalendarUndoConfirm } from "./calendar-preview";
import {
	CalendarLastResult,
	CalendarStatusSummary,
} from "./calendar-coordinator-status";
import { useCalendarCoordinatorActions } from "./use-calendar-coordinator-actions";
import { useCalendarCoordinatorData } from "./use-calendar-coordinator-data";

export function WorkspaceCalendarCoordinator({
	workspaceId,
}: {
	workspaceId: string;
}) {
	const [configuration, setConfiguration] = useState<Configuration | null>(
		null,
	);
	const [resourceIds, setResourceIds] = useState<string[]>([]);
	const [workerId, setWorkerId] = useState("");
	const [skillId, setSkillId] = useState("");
	const [reviewedRevision, setReviewedRevision] = useState<number | null>(null);
	const [actions, setActions] = useState<CalendarAction[]>([...ACTIONS]);
	const expiresId = useId();
	const [expires, setExpires] = useState<Date | null>(
		() => new Date(Math.floor(Date.now() / 60_000) * 60_000 + 7 * 86_400_000),
	);
	const [windowDays, setWindowDays] = useState("30");
	const [addCalendar, setAddCalendar] = useState(false);
	const [acknowledged, setAcknowledged] = useState(false);
	const [dirty, setDirty] = useState(false);
	const [plan, setPlan] = useState<Plan | null>(null);
	const [undoReviewed, setUndoReviewed] = useState(false);
	const [revoking, setRevoking] = useState<{
		id: string;
		name: string;
	} | null>(null);
	const [revokeOpen, setRevokeOpen] = useState(false);
	const [deliveryModes, setDeliveryModes] = useState<
		Record<string, "push" | "poll">
	>({});
	const data = useCalendarCoordinatorData({
		workspaceId,
		configuration,
		workerId,
		skillId,
		reviewedRevision,
		resourceIds,
		actions,
	});
	const {
		configurations,
		tedis,
		grants,
		skills,
		skill,
		status,
		resources,
		selected,
		allAccounts,
		calendarsReady,
		executable,
		eligibleSkills,
		revisionValid,
		owned,
		bound,
		accessGranted,
		relevantGrants,
		tools,
	} = data;
	useEffect(() => {
		if (!configuration && configurations.data?.[0]) {
			const saved = configurations.data[0];
			setConfiguration(saved);
			setWorkerId(saved.tediId);
			setSkillId(saved.skillId);
			setReviewedRevision(saved.skillRevision);
			setResourceIds(
				saved.calendars.map((calendar) => calendar.workspaceResourceId),
			);
			setActions(saved.actions.length ? saved.actions : [...ACTIONS]);
			setWindowDays(String(saved.rollingDays));
			setDeliveryModes(
				Object.fromEntries(
					saved.calendars.map((calendar) => [
						calendar.workspaceResourceId,
						calendar.deliveryMode,
					]),
				),
			);
		}
	}, [configuration, configurations.data]);
	const {
		attach,
		consent,
		configure,
		preview,
		enable,
		enableMonitoring,
		apply,
		disable,
		revoke,
		recover,
		undoPreview,
		undo,
		busy,
		error,
	} = useCalendarCoordinatorActions({
		workspaceId,
		data,
		configuration,
		workerId,
		skillId,
		reviewedRevision,
		actions,
		expires,
		windowDays,
		deliveryModes,
		acknowledged,
		dirty,
		plan,
		undoReviewed,
		setAddCalendar,
		setDirty,
		setPlan,
		setConfiguration,
		setUndoReviewed,
	});
	const change = () => {
		setDirty(true);
		setAcknowledged(false);
		setUndoReviewed(false);
		setPlan(null);
	};
	return (
		<Card size="sm">
			<CardHeader>
				<CardTitle>Calendar blocking</CardTitle>
				<CardDescription>
					Select calendars, review access, and preview private Busy blockers
					before enabling automatic coordination.
				</CardDescription>
			</CardHeader>
			<CardContent className="grid gap-4">
				{configurations.isError && (
					<LoadError
						title={<>Calendar setup unavailable</>}
						error={configurations.error}
						onRetry={() => {
							void configurations.refetch();
						}}
						retrying={configurations.isFetching}
						help="Calendar blocking could not be loaded. Activation is unavailable."
					/>
				)}
				{configuration && (
					<CalendarStatusSummary
						configuration={configuration}
						status={status}
						disabled={busy || dirty}
						monitoringPending={enableMonitoring.isPending}
						monitoringError={
							enableMonitoring.isError ? enableMonitoring.error : null
						}
						onEnableMonitoring={(saved) => enableMonitoring.mutate(saved)}
					/>
				)}
				<Text as="p" role="label">
					1. Calendars to coordinate
				</Text>
				{resources.map((resource) => {
					const account = allAccounts.find(
						(row) => row.connectionInstanceId === resource.connectionInstanceId,
					);
					return (
						<div key={resource.id} className="flex items-center gap-2">
							<Checkbox
								aria-label={`Include ${resource.name}`}
								checked={resourceIds.includes(resource.id)}
								onCheckedChange={(checked) => {
									change();
									setResourceIds((ids) =>
										checked === true
											? [...ids, resource.id]
											: ids.filter((id) => id !== resource.id),
									);
								}}
								disabled={busy}
							/>
							{resource.name} ·{" "}
							{account
								? calendarAccountLabel(account)
								: "Account needs verification"}{" "}
							·{" "}
							{resource.connectionScope === "user"
								? "Personal account"
								: "Organization account"}
							{!resource.connectionInstanceId && " · Choose the account again"}
							<Select
								value={deliveryModes[resource.id] ?? "push"}
								items={{
									push: "Immediate notifications",
									poll: "Periodic check",
								}}
								disabled={busy}
								onValueChange={(value) => {
									if (value !== "push" && value !== "poll") return;
									change();
									setDeliveryModes((current) => ({
										...current,
										[resource.id]: value,
									}));
								}}
							>
								<SelectTrigger aria-label={`Monitoring for ${resource.name}`}>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="push">
										Receive immediate change notifications
									</SelectItem>
									<SelectItem value="poll">
										Check periodically (fallback)
									</SelectItem>
								</SelectContent>
							</Select>
						</div>
					);
				})}
				<Button
					type="button"
					variant="outline"
					onClick={() => setAddCalendar((value) => !value)}
				>
					Add a calendar
				</Button>
				{addCalendar && (
					<CalendarResourcePicker
						disabled={busy}
						onSelect={(choice) => attach.mutate(choice)}
					/>
				)}
				<Text as="p" role="label">
					2. Worker and reviewed skill
				</Text>
				<Select
					value={workerId}
					onValueChange={(value) => {
						change();
						setWorkerId(value ?? "");
						setSkillId("");
						setReviewedRevision(null);
					}}
					disabled={busy}
				>
					<SelectTrigger aria-label="Calendar worker">
						<SelectValue placeholder="Choose a worker" />
					</SelectTrigger>
					<SelectContent>
						{(tedis.data?.data ?? [])
							.filter(
								(worker) =>
									worker.status === "active" &&
									worker.runtimeState !== "archived" &&
									!worker.retiredAt,
							)
							.map((worker) => (
								<SelectItem key={worker.id} value={worker.id}>
									{worker.displayName ?? worker.name}
								</SelectItem>
							))}
					</SelectContent>
				</Select>
				{tedis.isError && (
					<LoadError
						title="Calendar workers could not be loaded"
						error={tedis.error}
						onRetry={() => tedis.refetch()}
						retrying={tedis.isFetching}
					/>
				)}
				<Select
					value={skillId}
					onValueChange={(value) => {
						change();
						setSkillId(value ?? "");
						setReviewedRevision(null);
					}}
					disabled={busy}
				>
					<SelectTrigger aria-label="Calendar coordination skill">
						<SelectValue placeholder="Choose the calendar skill" />
					</SelectTrigger>
					<SelectContent>
						{eligibleSkills.map((entry) => (
							<SelectItem key={entry.id} value={entry.id}>
								{entry.title}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				{skills.isError && (
					<Text as="p" tone="error">
						This worker's skills could not be checked. Activation is
						unavailable.
					</Text>
				)}
				{workerId && skills.isSuccess && !eligibleSkills.length && (
					<Text as="p" tone="error">
						This worker has no eligible calendar skill. Install an active
						executable calendar reconciliation skill for this worker before
						enabling calendar blocking.
					</Text>
				)}
				{skill && (
					<>
						<Link href={`/skills/${skill.id}`}>
							Review skill instructions and automation
						</Link>
						<Text as="p">
							{skill.title} · Revision {skill.revision}
						</Text>
						<Button
							type="button"
							variant="outline"
							disabled={!executable}
							onClick={() => {
								change();
								setReviewedRevision(skill.revision);
							}}
						>
							Use this reviewed revision
						</Button>
						{!executable && (
							<Text as="p" tone="error">
								This skill must belong to the selected worker, be active, proven
								or crystallized, and include an executable calendar
								reconciliation automation. Activation is unavailable.
							</Text>
						)}
					</>
				)}
				<Text as="p" role="label">
					3. Personal access
				</Text>
				<Text as="p">
					Read the selected calendars and monitor them using the methods
					selected above, and:
				</Text>
				{ACTIONS.map((action) => (
					<Label key={action} className="flex items-center gap-2">
						<Checkbox
							aria-label={actionLabels[action]}
							checked={actions.includes(action)}
							onCheckedChange={(checked) => {
								change();
								setActions((current) =>
									checked === true
										? [...current, action]
										: current.filter((value) => value !== action),
								);
							}}
							disabled={busy}
						/>
						{actionLabels[action]}
					</Label>
				))}
				<div className="grid gap-1">
					<Label htmlFor={expiresId}>Access expires (UTC)</Label>
					<DateTimePicker
						id={expiresId}
						aria-label="Access expires (UTC)"
						timeZone="UTC"
						value={expires}
						disabled={busy}
						onChange={(next) => {
							change();
							setExpires(next);
						}}
					/>
				</div>
				<Text as="p" tone="secondary">
					Access applies only to these calendars, this worker and this skill. It
					lasts until you revoke it here or it expires, even after the skill is
					edited. Meeting titles and attendees are not copied into blockers.
				</Text>
				<Label className="flex items-center gap-2">
					<Checkbox
						aria-label="I reviewed the calendars, skill revision, actions and access expiry"
						checked={acknowledged}
						onCheckedChange={(value) => setAcknowledged(value === true)}
					/>
					I reviewed the calendars, skill revision, actions and access expiry.
				</Label>
				{owned.length > 0 && (
					<Button
						type="button"
						variant="outline"
						disabled={
							busy ||
							!acknowledged ||
							!bound ||
							!revisionValid ||
							!executable ||
							!workerId ||
							!tools.length ||
							!actions.length ||
							grants.isError
						}
						onClick={() => consent.mutate()}
					>
						Grant selected personal access
					</Button>
				)}
				{grants.isError && (
					<Text as="p" tone="error">
						Personal access could not be checked. Activation is unavailable.
					</Text>
				)}
				{relevantGrants.map((grant) => {
					const name =
						resources.find((resource) => resource.id === grant.resourceId)
							?.name ?? "Calendar access";
					return (
						<div
							key={grant.id}
							className="flex flex-wrap items-center justify-between gap-2"
						>
							<Text as="p" tone="secondary">
								{name} · expires{" "}
								<time dateTime={grant.expiresAt}>
									{absoluteTime(grant.expiresAt)}
								</time>
							</Text>
							<Button
								type="button"
								variant="outline"
								disabled={busy}
								onClick={() => {
									revoke.reset();
									setRevoking({ id: grant.id, name });
									setRevokeOpen(true);
								}}
							>
								Revoke access
							</Button>
						</div>
					);
				})}
				<ConfirmDialog
					open={revokeOpen}
					onOpenChange={setRevokeOpen}
					title={`Revoke access to ${revoking?.name ?? "this calendar"}?`}
					description="Calendar coordination stops using this calendar until you grant access again."
					confirmLabel="Revoke access"
					pendingLabel="Revoking…"
					retryLabel="Try again"
					destructive
					isPending={revoke.isPending}
					error={revoke.error}
					onConfirm={() => {
						if (!revoking) return;
						revoke.mutate(revoking.id, {
							onSuccess: () => setRevokeOpen(false),
						});
					}}
				/>
				<Text as="p" role="label">
					4. Preview and enable
				</Text>
				<Label className="grid gap-1">
					Preview days
					<Input
						aria-label="Preview days"
						type="number"
						min={1}
						max={90}
						value={windowDays}
						onChange={(event) => {
							change();
							setWindowDays(event.target.value);
						}}
					/>
				</Label>
				{selected.length >= 2 && !calendarsReady && (
					<Text as="p" tone="error">
						Selected calendar permissions are incomplete or safe blocker updates
						are unavailable. Automatic coordination cannot be enabled.
					</Text>
				)}
				<div className="flex flex-wrap gap-2">
					<Button
						type="button"
						variant="outline"
						disabled={
							busy ||
							configurations.isError ||
							!bound ||
							!workerId ||
							!revisionValid ||
							!executable
						}
						onClick={() => configure.mutate()}
					>
						Save setup
					</Button>
					<Button
						type="button"
						variant="outline"
						disabled={busy || !configuration || dirty}
						onClick={() => preview.mutate()}
					>
						Preview changes
					</Button>
					<Button
						type="button"
						disabled={
							busy ||
							!calendarsReady ||
							!configuration ||
							dirty ||
							!plan?.complete ||
							plan.purpose !== "reconcile" ||
							!actions.length ||
							Boolean(plan.conflicts.length) ||
							!accessGranted ||
							!acknowledged
						}
						onClick={() => enable.mutate()}
					>
						Enable blocker changes
					</Button>
					<Button
						type="button"
						variant="outline"
						disabled={
							busy ||
							configuration?.mode !== "active" ||
							dirty ||
							!plan?.complete ||
							plan.purpose !== "reconcile" ||
							!actions.length ||
							Boolean(plan.conflicts.length) ||
							!accessGranted ||
							!acknowledged
						}
						onClick={() => apply.mutate()}
					>
						Apply this preview
					</Button>
					{configuration?.mode === "active" && (
						<Button
							type="button"
							variant="outline"
							disabled={busy}
							onClick={() => disable.mutate()}
						>
							Disable calendar blocking
						</Button>
					)}
				</div>
				<Text as="p" tone="secondary">
					Enabling installs the selected notification or periodic checking
					methods and starts reconciliation only when every selected account is
					ready. Monitoring status and the last result are reported separately
					above.
				</Text>

				<CalendarLastResult
					status={status}
					busy={busy}
					dirty={dirty}
					onRecover={() => recover.mutate()}
					onPreviewUndo={() => undoPreview.mutate()}
				/>
				{plan && <CalendarPreview plan={plan} resources={resources} />}
				{plan?.purpose === "compensate" && (
					<CalendarUndoConfirm
						reviewed={undoReviewed}
						onReviewedChange={setUndoReviewed}
						disabled={
							busy || dirty || !plan.complete || Boolean(plan.conflicts.length)
						}
						onUndo={() => undo.mutate()}
					/>
				)}

				{error && (
					<Alert variant="destructive">
						<AlertTitle>Calendar setup needs attention</AlertTitle>
						<AlertDescription>
							{errorMessage(
								error,
								"This calendar action could not be completed. Try again.",
							)}
						</AlertDescription>
					</Alert>
				)}
			</CardContent>
		</Card>
	);
}
