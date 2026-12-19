import { type FormEvent, useState } from "react";
import { Input } from "@/components/kumo/input";

/** A name field that saves on Enter or when focus leaves, and gives up on Escape. */
export function RenameField({
	title,
	maxLength,
	onSave,
	onCancel,
}: {
	title: string | null;
	maxLength: number;
	onSave: (title: string) => void;
	onCancel: () => void;
}) {
	const [value, setValue] = useState(title ?? "");
	const finish = () => {
		const next = value.replace(/\s+/g, " ").trim();
		if (next && next !== title) onSave(next);
		else onCancel();
	};
	return (
		<form
			className="flex min-w-0 flex-1"
			onSubmit={(event: FormEvent) => {
				event.preventDefault();
				finish();
			}}
		>
			<Input
				aria-label="Conversation name"
				autoFocus
				className="min-w-0 flex-1"
				maxLength={maxLength}
				onBlur={finish}
				onChange={(event) => setValue(event.target.value)}
				onFocus={(event) => event.target.select()}
				onKeyDown={(event) => {
					if (event.key !== "Escape") return;
					event.preventDefault();
					onCancel();
				}}
				size="sm"
				value={value}
			/>
		</form>
	);
}
