import { germanCopy } from "@/shared/os-copy-de";
import { useId, useState } from "react";
import {
	BuiltInWorkExecutorSchema,
	WorkExecutorSchema,
	workExecutorReference,
	type WorkExecutor,
} from "@tedix/api-contract/schemas/work-execution";
import type { WorkDispatchConfig } from "@tedix/api-contract/schemas/os-session-apps";
import { Label } from "@/components/kumo/label";
import { Button } from "@/components/kumo/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { isLocalSession } from "@/lib/local-inference";
import { tediDoesTasks } from "@/lib/work-executor-reference";
import { workExecutorLabel } from "@tedix/api-contract/utils/work-executor-label";
import { taskTediLabel, useTaskTedis } from "./task-tedi-choice";

/** What can do a task in Tedix on this Mac; other apps need Tedix Cloud. */
const LOCAL_EXECUTORS: readonly WorkExecutor[] = [
	"human",
	"tedi",
	"codex",
	"claude-code",
	"opencode",
];

export function WorkExecutorSelect({
	value,
	tediId = null,
	onChange,
	disabled,
	describedBy,
	id: providedId,
	configured,
	localAppsOptional = false,
	allowTedi = true,
}: {
	value: WorkExecutor | null;
	/** The one tedi on the task, once someone chose it. */
	tediId?: string | null;
	onChange: (value: WorkExecutor) => void;
	disabled?: boolean;
	describedBy?: string;
	id?: string;
	configured?: WorkDispatchConfig["choices"];
	localAppsOptional?: boolean;
	allowTedi?: boolean;
}) {
	const generatedId = useId();
	const [showLocalApps, setShowLocalApps] = useState(false);
	const id = providedId ?? generatedId;
	const local = isLocalSession();
	const labels = new Map<string, string>(
		configured?.map(({ executor, label }) => [executor, label]),
	);
	const choices: WorkExecutor[] = configured
		? configured
				.map(({ executor }) => executor)
				.filter((executor) => !local || executor !== "local-model")
		: BuiltInWorkExecutorSchema.options.filter(
				(executor) =>
					(!local || LOCAL_EXECUTORS.includes(executor)) &&
					(executor !== "tedi" || tediDoesTasks()) &&
					(!localAppsOptional ||
						showLocalApps ||
						workExecutorReference(executor).type !== "external_agent"),
			);
	if (value && !choices.includes(value)) choices.push(value);
	const available = allowTedi
		? choices
		: choices.filter((choice) => choice !== "tedi");
	const selection = value && available.includes(value) ? value : null;
	const tedis = useTaskTedis(available.includes("tedi")).data;
	const items = Object.fromEntries(
		available.map((executor) => [
			executor,
			labels.get(executor) ??
				(executor === "tedi"
					? taskTediLabel(tedis, tediId, value === "tedi")
					: workExecutorLabel(executor)),
		]),
	);
	return (
		<>
			<Label htmlFor={id}>
				{germanCopy(
					"Who should do this task?",
					"Wer soll diese Aufgabe übernehmen?",
				)}
			</Label>
			<Select
				value={selection}
				items={items}
				// The picker can report no selection when its options change.
				onValueChange={(next) => {
					const executor = WorkExecutorSchema.safeParse(next);
					if (executor.success) onChange(executor.data);
				}}
				disabled={disabled}
			>
				<SelectTrigger
					id={id}
					aria-label={germanCopy(
						"Who should do this task?",
						"Wer soll diese Aufgabe übernehmen?",
					)}
					aria-describedby={describedBy}
				>
					<SelectValue
						placeholder={germanCopy(
							"Choose a person or agent",
							"Person oder Agent auswählen",
						)}
					/>
				</SelectTrigger>
				<SelectContent>
					{available.map((executor) => (
						<SelectItem key={executor} value={executor}>
							{items[executor]}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
			{localAppsOptional && !disabled ? (
				<Button
					type="button"
					variant="ghost"
					size="sm"
					className="justify-self-start"
					aria-expanded={showLocalApps}
					onClick={() => setShowLocalApps(!showLocalApps)}
				>
					{showLocalApps
						? "Hide coding apps"
						: germanCopy(
								"Show optional coding apps",
								"Optionale Programmier-Apps anzeigen",
							)}
				</Button>
			) : null}
		</>
	);
}
