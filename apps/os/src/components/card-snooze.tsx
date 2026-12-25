import { useState } from "react";
import { osApi } from "@/lib/api";
import { Button } from "./kumo/button";
import { DateTimePicker } from "./kumo/date-picker";
import { decisionText } from "@/shared/os-copy-decisions";

function tomorrowMorning(now = new Date()) {
	const tomorrow = new Date(now);
	tomorrow.setDate(tomorrow.getDate() + 1);
	tomorrow.setHours(9, 0, 0, 0);
	return tomorrow.toISOString();
}

export function CardSnooze({
	request,
	onSnoozed,
}: {
	request: { id: string; version: number };
	onSnoozed: () => Promise<unknown>;
}) {
	const [until, setUntil] = useState<Date | null>(null);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	async function snooze(at: string) {
		if (pending) return;
		setPending(true);
		setError("");
		try {
			await osApi.workInteractions.snooze({
				requestId: request.id,
				expectedVersion: request.version,
				until: at,
			});
			await onSnoozed();
		} catch {
			setError(
				decisionText("Could not snooze this card. Refresh and try again."),
			);
		} finally {
			setPending(false);
		}
	}
	return (
		<>
			<Button disabled={pending} onClick={() => void snooze(tomorrowMorning())}>
				{decisionText("Snooze until tomorrow")}
			</Button>
			<DateTimePicker
				aria-label={decisionText("Snooze until")}
				value={until}
				onChange={setUntil}
				disabled={pending}
			/>
			<Button
				disabled={pending || !until || until.getTime() <= Date.now()}
				onClick={() => {
					if (until) void snooze(until.toISOString());
				}}
			>
				{decisionText("Snooze until chosen time")}
			</Button>
			{error && <p role="alert">{error}</p>}
		</>
	);
}
