import { Label } from "@/components/kumo/label";
import { Textarea } from "@/components/kumo/textarea";

export function ExperienceStartersField({
	id,
	value,
	disabled,
	onChange,
}: {
	id: string;
	value: string;
	disabled: boolean;
	onChange(value: string): void;
}) {
	return (
		<div className="col-span-full grid gap-1">
			<Label htmlFor={id}>Suggested questions</Label>
			<Textarea
				id={id}
				aria-label="Suggested questions"
				rows={4}
				value={value}
				disabled={disabled}
				onChange={(event) => onChange(event.target.value)}
			/>
			<span className="font-normal text-kumo-subtle type-tedix-body">
				One question per line, up to 6. All questions appear in the preview.
			</span>
		</div>
	);
}
