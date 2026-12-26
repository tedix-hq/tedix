import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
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
import { Text } from "@/components/kumo/text";
import { useUpdateSkillSchedule } from "@/components/skill-schedule-controls";
import { osLocale } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { cronForLocalDays, scheduleInWords } from "@/lib/skill-schedule-words";
import { OS_COPY } from "@/shared/os-copy";

const DAYS: { value: string; label: string; days: number[] | null }[] = [
	{ value: "every", label: "Every day", days: null },
	{ value: "weekdays", label: "Every weekday", days: [1, 2, 3, 4, 5] },
	...[1, 2, 3, 4, 5, 6, 0].map((day) => ({
		value: String(day),
		label: `Every ${OS_COPY.weekdays[day]}`,
		days: [day],
	})),
];

/** Gives a skill its first schedule, in the person's own time zone. */
export function AddSkillScheduleDialog({
	skillId,
	timeZone,
	close,
}: {
	skillId: string;
	timeZone: string;
	close: () => void;
}) {
	const [choice, setChoice] = useState("every");
	const [time, setTime] = useState("09:00");
	// One zone offset while the dialog is open, so the time shown is the time saved.
	const [reference] = useState(() => new Date());
	const add = useUpdateSkillSchedule(close);
	const cron = cronForLocalDays(
		DAYS.find((option) => option.value === choice)?.days ?? null,
		time,
		timeZone,
		reference,
	);
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !add.isPending) close();
			}}
		>
			<DialogContent showCloseButton={!add.isPending}>
				<DialogHeader>
					<DialogTitle>Add schedule</DialogTitle>
					<DialogDescription>
						The skill then runs on its own at this time.
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (cron && !add.isPending) add.mutate({ id: skillId, cron });
					}}
				>
					<KumoSelect<string>
						label="Days"
						value={choice}
						items={DAYS}
						disabled={add.isPending}
						onValueChange={(value) => {
							if (value) setChoice(value);
						}}
					/>
					<Input
						label="Time"
						type="time"
						value={time}
						onChange={(event) => setTime(event.target.value)}
						disabled={add.isPending}
					/>
					<Text role="label" tone="secondary">
						{cron
							? `${scheduleInWords(cron, timeZone, { reference, locale: osLocale() }).text}, in your time zone (${timeZone}).`
							: "Enter a time."}
					</Text>
					{add.isError ? (
						<Alert variant="destructive">
							<AlertTitle>Schedule not added</AlertTitle>
							<AlertDescription>
								{errorMessage(add.error, "The schedule could not be saved.")}
							</AlertDescription>
						</Alert>
					) : null}
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							disabled={add.isPending}
							onClick={close}
						>
							Cancel
						</Button>
						<Button type="submit" disabled={add.isPending || !cron}>
							{add.isPending ? "Saving…" : "Add schedule"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
