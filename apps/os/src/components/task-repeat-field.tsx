import { Checkbox } from "@/components/kumo/checkbox";
import { Input } from "@/components/kumo/input";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import {
	chosenRepeat,
	nextCopyText,
	type RepeatChoice,
	type RepeatMode,
	repeatOptions,
} from "@/lib/task-repeat-words";
import { OS_COPY } from "@/shared/os-copy";

/** How a task repeats, chosen next to its due date. */
export function TaskRepeatField({
	choice,
	dueDate,
	always,
	disabled,
	onChange,
}: {
	choice: RepeatChoice;
	dueDate: string;
	/** The task repeats already, or that is what the form is for. */
	always?: boolean;
	disabled?: boolean;
	onChange: (choice: RepeatChoice) => void;
}) {
	const options = repeatOptions(choice, dueDate).filter(
		(option) => !always || option.value !== "none",
	);
	const repeat = chosenRepeat(choice, dueDate);
	const needsDate =
		choice.mode !== "none" && choice.mode !== "after" && !dueDate;
	return (
		<div className="grid min-w-0 gap-2">
			<KumoSelect<RepeatMode>
				label="Repeat"
				value={choice.mode}
				items={options}
				disabled={disabled}
				onValueChange={(mode) =>
					mode && onChange({ ...choice, mode, monthDay: undefined })
				}
			/>
			{choice.mode === "days" ? (
				<Checkbox.Group
					legend="Days"
					className="gap-2"
					controlFirst
					disabled={disabled}
					value={choice.days.map(String)}
					onValueChange={(days) =>
						onChange({ ...choice, days: days.map(Number) })
					}
				>
					{[1, 2, 3, 4, 5, 6, 0].map((day) => (
						<Checkbox.Item
							key={day}
							value={String(day)}
							label={OS_COPY.weekdays[day]!}
						/>
					))}
				</Checkbox.Group>
			) : null}
			{choice.mode === "after" ? (
				<Input
					label="Days after it is done"
					type="number"
					min={1}
					max={365}
					step={1}
					value={choice.afterDoneDays}
					onChange={(event) =>
						onChange({ ...choice, afterDoneDays: event.target.value })
					}
					disabled={disabled}
				/>
			) : null}
			{choice.mode === "none" ? null : (
				<Text role="label" tone="secondary" aria-live="polite">
					{needsDate
						? "Choose a due date first. It is the day of the first one."
						: repeat
							? `${nextCopyText(repeat, dueDate)} Only one is open at a time.`
							: choice.mode === "days"
								? "Choose at least one day."
								: "Enter 1 to 365 days."}
				</Text>
			)}
		</div>
	);
}
