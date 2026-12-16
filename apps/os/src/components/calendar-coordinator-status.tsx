import { errorMessage } from "../lib/orpc-error";
import { formatDateTime } from "@/lib/time";
import { Alert, LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import {
	compensationCandidates,
	coordinatorStatusText,
	type Configuration,
} from "./calendar-coordinator-readiness";
import { CalendarRemovalReceipt } from "./calendar-preview";
import type { useCalendarCoordinatorData } from "./use-calendar-coordinator-data";

type Status = ReturnType<typeof useCalendarCoordinatorData>["status"];
type Outcome = NonNullable<
	NonNullable<Status["data"]>["lastReceipt"]
>["outcome"];

const outcomeLabels: Record<Outcome, string> = {
	confirmed: "All changes confirmed",
	partial: "Only some changes were confirmed",
	conflict: "Some changes conflicted",
};

export function CalendarStatusSummary({
	configuration,
	status,
	disabled,
	monitoringPending,
	monitoringError,
	onEnableMonitoring,
}: {
	configuration: Configuration;
	status: Status;
	disabled: boolean;
	monitoringPending: boolean;
	monitoringError: unknown;
	onEnableMonitoring: (configuration: Configuration) => void;
}) {
	const lastReceipt = status.data?.lastReceipt;
	const lastResult = lastReceipt
		? outcomeLabels[lastReceipt.outcome]
		: "No calendar check recorded";
	return (
		<>
			<Badge
				role="status"
				variant={configuration.mode === "active" ? "warning" : "outline"}
			>
				{coordinatorStatusText(configuration.mode, status.data?.monitoring)}
			</Badge>
			{status.isSuccess &&
				status.data.configuration.mode === "active" &&
				status.data.monitoring !== "active" && (
					<div>
						<Button
							type="button"
							variant="outline"
							disabled={disabled}
							onClick={() => onEnableMonitoring(status.data.configuration)}
						>
							{monitoringPending
								? "Turning on monitoring…"
								: "Turn on monitoring"}
						</Button>
					</div>
				)}
			{monitoringError != null && (
				<Alert
					variant="destructive"
					description={errorMessage(
						monitoringError,
						"Calendar monitoring could not be turned on. Try again.",
					)}
				/>
			)}
			{status.data && (
				<Text as="p" tone="secondary">
					{status.data.message} Last result: {lastResult}.
				</Text>
			)}
			{status.isError && (
				<LoadError
					title="Monitoring status could not be checked"
					error={status.error}
					onRetry={() => status.refetch()}
					retrying={status.isFetching}
				/>
			)}
		</>
	);
}

export function CalendarLastResult({
	status,
	busy,
	dirty,
	onRecover,
	onPreviewUndo,
}: {
	status: Status;
	busy: boolean;
	dirty: boolean;
	onRecover: () => void;
	onPreviewUndo: () => void;
}) {
	const undoIds = compensationCandidates(
		status.data?.lastReceipt?.mutations ?? [],
	);
	return (
		<>
			{status.data?.lastSuccessfulReconcileAt && (
				<Text as="p" tone="secondary">
					Last successful calendar check:{" "}
					{formatDateTime(new Date(status.data.lastSuccessfulReconcileAt))}
				</Text>
			)}
			{status.data?.lastReceipt && (
				<div className="grid gap-2">
					<CalendarRemovalReceipt
						mutations={status.data.lastReceipt.mutations}
					/>
					{status.data.lastReceipt.mutations.some(
						(mutation) =>
							mutation.state === "uncertain" || mutation.state === "intent",
					) && (
						<>
							<Text as="p" tone="error">
								Some calendar changes have an unknown result. Check what was
								saved before retrying.
							</Text>
							<Button
								type="button"
								variant="outline"
								disabled={busy}
								onClick={() => onRecover()}
							>
								Check uncertain changes
							</Button>
						</>
					)}
					{undoIds.length > 0 && (
						<>
							<Text as="p" tone="secondary">
								Undo reviews up to 20 eligible confirmed changes from the latest
								result. It pauses monitoring and restores only owned blockers
								that still match that result. Deleted blockers and changes
								without safe provider support cannot be undone here.
							</Text>
							<Button
								type="button"
								variant="outline"
								disabled={busy || dirty}
								onClick={() => onPreviewUndo()}
							>
								Preview undo of latest changes
							</Button>
						</>
					)}
				</div>
			)}
		</>
	);
}
