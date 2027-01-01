/** Starting an instruction skill that declares inputs, as a new chat. */

import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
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
import { Text } from "@/components/kumo/text";
import { SkillRunFields } from "@/components/skill-run-fields";
import { keepHandoffDraft } from "@/lib/chat-handoff";
import { chatTaskMessage, fileInputNames } from "@/lib/chat-task";
import { inputLabel } from "@/lib/skill-anatomy-labels";
import {
	initialSkillRunFieldValues,
	skillRunFields,
	skillRunParams,
} from "@/lib/skill-run-fields";

export function SkillUseInChat({ skill }: { skill: SkillEntry }) {
	const files = fileInputNames(skill.inputSchema);
	const fields = skillRunFields(skill.inputSchema).filter(
		(field) => !files.includes(field.name),
	);
	const [open, setOpen] = useState(false);
	const [values, setValues] = useState(() =>
		initialSkillRunFieldValues(fields),
	);
	const [errors, setErrors] = useState<Record<string, string>>({});
	const start = () => {
		const result = skillRunParams(fields, values);
		if (!result.ok) {
			setErrors(result.errors);
			return;
		}
		const id = `task-${skill.id}`;
		keepHandoffDraft(
			id,
			chatTaskMessage(
				skill.slug ?? "",
				fields
					.filter((field) => field.name in result.params)
					.map((field) => ({
						label: inputLabel(field.name),
						value: String(values[field.name]),
					})),
				files.map(inputLabel),
			),
		);
		const url = new URL("/chat", window.location.origin);
		url.searchParams.set("handoff", id);
		window.location.assign(url);
	};
	return (
		<>
			<Button onClick={() => setOpen(true)}>Use in chat</Button>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{skill.title}</DialogTitle>
						<DialogDescription>
							A new chat opens with your values written. Check it, then send.
						</DialogDescription>
					</DialogHeader>
					<form
						className="grid min-w-0 gap-4"
						onSubmit={(event) => {
							event.preventDefault();
							start();
						}}
					>
						<SkillRunFields
							fields={fields}
							values={values}
							errors={errors}
							onChange={(name, value) =>
								setValues((current) => ({ ...current, [name]: value }))
							}
						/>
						{files.length ? (
							<Text as="p" role="label" className="m-0">
								Attach before sending: {files.map(inputLabel).join(", ")}
							</Text>
						) : null}
						<DialogFooter>
							<Button type="submit">Open chat</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>
		</>
	);
}
