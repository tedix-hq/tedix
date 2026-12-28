import { useState } from "react";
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
import { Text } from "@/components/kumo/text";
import { localDateTimeValue, snoozePresets } from "@/lib/chat-state";
import { shortDeadline } from "@/lib/time";

/** Snooze a chat until one of the usual times or one the person picks. */
export function ChatSnoozeDialog({
	open,
	onOpenChange,
	onSnooze,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onSnooze: (snoozedUntil: string) => void;
}) {
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			{/* Mounted only while open, so the times are read when it opens. */}
			{open ? (
				<DialogContent size="sm">
					<SnoozeChoices
						onCancel={() => onOpenChange(false)}
						onSnooze={(until) => {
							onSnooze(until.toISOString());
							onOpenChange(false);
						}}
					/>
				</DialogContent>
			) : null}
		</Dialog>
	);
}

function SnoozeChoices({
	onCancel,
	onSnooze,
}: {
	onCancel: () => void;
	onSnooze: (until: Date) => void;
}) {
	const [now] = useState(() => new Date());
	const [custom, setCustom] = useState(() =>
		localDateTimeValue(new Date(now.getTime() + 3_600_000)),
	);
	const [invalid, setInvalid] = useState(false);
	return (
		<form
			className="contents"
			onSubmit={(event) => {
				event.preventDefault();
				const until = new Date(custom);
				if (!(until.getTime() > Date.now())) return setInvalid(true);
				onSnooze(until);
			}}
		>
			<DialogHeader>
				<DialogTitle>Snooze chat</DialogTitle>
				<DialogDescription>
					It comes back at this time, or sooner when something new happens in
					it.
				</DialogDescription>
			</DialogHeader>
			<div className="grid gap-1">
				{snoozePresets(now).map((preset) => (
					<Button
						className="w-full justify-between gap-3"
						key={preset.label}
						onClick={() => onSnooze(preset.until)}
						type="button"
						variant="ghost"
					>
						<span>{preset.label}</span>
						<Text as="span" role="label" tone="secondary">
							{shortDeadline(preset.until.toISOString(), now)}
						</Text>
					</Button>
				))}
			</div>
			<Input
				label="Custom date and time"
				min={localDateTimeValue(now)}
				onChange={(event) => {
					setCustom(event.target.value);
					setInvalid(false);
				}}
				required
				type="datetime-local"
				value={custom}
			/>
			{invalid ? (
				<div role="alert">
					<Text role="label" tone="error">
						Choose a time in the future.
					</Text>
				</div>
			) : null}
			<DialogFooter>
				<Button onClick={onCancel} type="button" variant="secondary">
					Cancel
				</Button>
				<Button type="submit">Snooze</Button>
			</DialogFooter>
		</form>
	);
}
