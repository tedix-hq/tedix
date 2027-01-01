import type {
	RemovalSchedule,
	RemovalScheduleChange,
} from "@tedix/api-contract/schemas/member-removal";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { useOsFormattingPreferences } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { formatScheduleTimestamp } from "@/lib/time";

export function removalScheduleKey({ schedule }: RemovalSchedule) {
	return JSON.stringify([schedule.kind, schedule.host, schedule.id]);
}

export function TeamRemovalSchedules({
	rows,
	busy,
	error,
	onChange,
}: {
	rows: RemovalSchedule[];
	busy: boolean;
	error: unknown;
	onChange: (change: RemovalScheduleChange) => void;
}) {
	useOsFormattingPreferences();
	const [authorizing, setAuthorizing] = useState<string | null>(null);
	const [instructions, setInstructions] = useState("");
	return (
		<section
			aria-labelledby="removal-schedules-heading"
			className="grid min-w-0 gap-2"
		>
			<h3
				id="removal-schedules-heading"
				className="font-semibold type-tedix-body"
			>
				Repeating tasks
			</h3>
			<Text role="caption" tone="secondary">
				Pause each task or have an eligible colleague authorize it with their
				own account.
			</Text>
			<ul className="grid gap-2">
				{rows.map((row) => {
					const key = removalScheduleKey(row);
					const editing = authorizing === key;
					const pending = row.status === "needs_authorization";
					const needsInstructions = row.schedule.kind === "tedi";
					return (
						<li
							key={key}
							className="grid min-w-0 gap-2 rounded-lg border border-kumo-line p-3"
						>
							<div className="min-w-0 wrap-anywhere">
								<Text role="label">{row.title}</Text>
								<Text role="caption" tone="secondary">
									{row.source}
								</Text>
							</div>
							<div className="grid">
								<Text role="caption">
									{pending
										? "Needs authorization"
										: row.status === "paused"
											? "Paused"
											: "Authorized by a colleague"}
								</Text>
								<Text role="caption" tone="secondary">
									Next run:{" "}
									{row.nextRunAt
										? formatScheduleTimestamp(row.nextRunAt)
										: row.status === "paused"
											? "None while paused"
											: "No run scheduled"}
								</Text>
							</div>
							{pending && editing ? (
								<>
									{needsInstructions ? (
										<label className="grid gap-1 type-tedix-body">
											Instructions for the tedi
											<Textarea
												value={instructions}
												onChange={(event) =>
													setInstructions(event.currentTarget.value)
												}
												maxLength={16_000}
												disabled={busy}
											/>
											<Text role="caption" tone="secondary">
												The tedi starts a fresh session with your instructions
												and the same schedule.
											</Text>
										</label>
									) : (
										<Text role="caption">
											Future runs of this task will be authorized by your
											account.
										</Text>
									)}
									<div className="flex flex-wrap gap-2">
										<Button
											disabled={
												busy || (needsInstructions && !instructions.trim())
											}
											onClick={() =>
												onChange({
													action: "authorize",
													schedule: row.schedule,
													...(needsInstructions
														? { instructions: instructions.trim() }
														: {}),
												})
											}
										>
											Authorize with my account
										</Button>
										<Button
											variant="ghost"
											disabled={busy}
											onClick={() => setAuthorizing(null)}
										>
											Back
										</Button>
									</div>
								</>
							) : pending ? (
								<div className="flex flex-wrap gap-2">
									<Button
										variant="secondary"
										disabled={busy}
										aria-label={`Pause ${row.title}`}
										onClick={() =>
											onChange({ action: "pause", schedule: row.schedule })
										}
									>
										Pause
									</Button>
									{row.canAuthorize && (
										<Button
											variant="secondary"
											disabled={busy}
											aria-label={`Take over ${row.title}`}
											onClick={() => {
												setInstructions("");
												setAuthorizing(key);
											}}
										>
											Take over
										</Button>
									)}
								</div>
							) : null}
						</li>
					);
				})}
			</ul>
			{error != null && (
				<Alert variant="destructive">
					<AlertDescription>{errorMessage(error)}</AlertDescription>
				</Alert>
			)}
		</section>
	);
}
