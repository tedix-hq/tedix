import { useId } from "react";
import {
	BuiltInWorkExecutorSchema,
	WorkExecutorSchema,
	type WorkExecutor,
} from "@tedix/api-contract/schemas/work-execution";
import type { WorkDispatchConfig } from "@tedix/api-contract/schemas/os-session-apps";
import { Label } from "@/components/kumo/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { workExecutorLabel } from "@tedix/api-contract/utils/work-executor-label";

export function WorkExecutorSelect({
	value,
	onChange,
	disabled,
	describedBy,
	id: providedId,
	configured,
}: {
	value: WorkExecutor | null;
	onChange: (value: WorkExecutor) => void;
	disabled?: boolean;
	describedBy?: string;
	id?: string;
	configured?: WorkDispatchConfig["choices"];
}) {
	const generatedId = useId();
	const id = providedId ?? generatedId;
	const labels = new Map<string, string>(
		configured?.map(({ executor, label }) => [executor, label]),
	);
	const choices: WorkExecutor[] = configured
		? configured.map(({ executor }) => executor)
		: [...BuiltInWorkExecutorSchema.options];
	if (value && !choices.includes(value)) choices.push(value);
	const items = Object.fromEntries(
		choices.map((executor) => [
			executor,
			labels.get(executor) ?? workExecutorLabel(executor),
		]),
	);
	return (
		<>
			<Label htmlFor={id}>Who should do this task?</Label>
			<Select
				value={value}
				items={items}
				onValueChange={(next) => onChange(WorkExecutorSchema.parse(next))}
				disabled={disabled}
			>
				<SelectTrigger
					id={id}
					aria-label="Who should do this task?"
					aria-describedby={describedBy}
				>
					<SelectValue placeholder="Choose a person or agent" />
				</SelectTrigger>
				<SelectContent>
					{choices.map((executor) => (
						<SelectItem key={executor} value={executor}>
							{items[executor]}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
		</>
	);
}
