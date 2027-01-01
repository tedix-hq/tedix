/** Starting an instruction skill that declares inputs, as a new chat. */

import { useQuery } from "@tanstack/react-query";
import { germanCopy } from "@/shared/os-copy-de";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { SkillRunFields } from "@/components/skill-run-fields";
import { useChatPersonalWorkspace } from "@/components/use-chat-personal-workspace";
import { keepHandoffDraft } from "@/lib/chat-handoff";
import { chatTaskMessage, fileInputNames } from "@/lib/chat-task";
import { inputLabel } from "@/lib/skill-anatomy-labels";
import {
	initialSkillRunFieldValues,
	skillRunFields,
	skillRunParams,
} from "@/lib/skill-run-fields";
import { osQuery } from "@/lib/os-query-options";

/**
 * Where the task's new chat opens: a workspace that holds its files and that
 * this person may write in, else their private chat.
 */
function useTaskPlace(workspaceIds: readonly string[], open: boolean) {
	const linked = open && workspaceIds.length > 0;
	const { personal, personalWorkspace, ensurePersonal } =
		useChatPersonalWorkspace({ needsFreshChat: linked, enabled: linked });
	const targets = useQuery({
		...osQuery.osWorkspaces.conversations.moveTargets.queryOptions({
			input: { workspaceId: personalWorkspace?.id ?? "" },
		}),
		enabled: linked && !!personalWorkspace,
		staleTime: 0,
	});
	const [chosen, setChosen] = useState<string>();
	const places = (targets.data?.items ?? []).filter(({ id }) =>
		workspaceIds.includes(id),
	);
	// A task kept in the private chat's own workspace already runs there.
	const inPrivate =
		!!personalWorkspace && workspaceIds.includes(personalWorkspace.id);
	return {
		checking: linked && targets.isPending && !personal.isError,
		failed:
			linked && (targets.isError || personal.isError || ensurePersonal.isError),
		places,
		place: places.find(({ id }) => id === chosen) ?? places[0],
		choose: setChosen,
		outOfReach: linked && targets.isSuccess && !places.length && !inPrivate,
	};
}

export function SkillUseInChat({
	skill,
	workspaceIds,
}: {
	skill: SkillEntry;
	/** Workspaces the task is linked to: where its files are. */
	workspaceIds: readonly string[];
}) {
	const files = fileInputNames(skill.inputSchema);
	const fields = skillRunFields(skill.inputSchema).filter(
		(field) => !files.includes(field.name),
	);
	const [open, setOpen] = useState(false);
	const [values, setValues] = useState(() =>
		initialSkillRunFieldValues(fields),
	);
	const [errors, setErrors] = useState<Record<string, string>>({});
	const where = useTaskPlace(workspaceIds, open);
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
		if (where.place) url.searchParams.set("workspace", where.place.id);
		window.location.assign(url);
	};
	return (
		<>
			<Button onClick={() => setOpen(true)}>
				{germanCopy("Use in chat", "Im Chat verwenden")}
			</Button>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{skill.title}</DialogTitle>
						<DialogDescription>
							{germanCopy(
								"A new chat opens with your values written. Check it, then send.",
								"Ein neuer Chat öffnet sich mit deinen Angaben. Prüfe ihn und sende ihn ab.",
							)}{" "}
							{where.checking || where.failed
								? null
								: where.place
									? germanCopy(
											`It runs in ${where.place.name}, where this task's files are. ${where.place.visibilityNotice ? "Members of that workspace can see the chat." : ""}`,
											`Er läuft in ${where.place.name}, wo die Dateien dieser Aufgabe liegen. ${where.place.visibilityNotice ? "Mitglieder dieses Arbeitsbereichs können den Chat sehen." : ""}`,
										)
									: where.outOfReach
										? null
										: germanCopy(
												"It runs in your private chat.",
												"Er läuft in deinem privaten Chat.",
											)}
						</DialogDescription>
					</DialogHeader>
					<form
						className="grid min-w-0 gap-4"
						onSubmit={(event) => {
							event.preventDefault();
							start();
						}}
					>
						{where.outOfReach ? (
							<Alert>
								<AlertDescription>
									{germanCopy(
										"This task's files are in a workspace you can't use. It will run in your private chat, where it can't change them. Ask an owner of that workspace for access.",
										"Die Dateien dieser Aufgabe liegen in einem Arbeitsbereich, den du nicht nutzen kannst. Sie läuft in deinem privaten Chat und kann sie dort nicht ändern. Bitte eine Person, der der Arbeitsbereich gehört, um Zugriff.",
									)}
								</AlertDescription>
							</Alert>
						) : null}
						{where.failed ? (
							<Alert variant="destructive">
								<AlertDescription>
									{germanCopy(
										"Could not check where this task runs. Close and try again.",
										"Es konnte nicht geprüft werden, wo diese Aufgabe läuft. Schließe das Fenster und versuche es noch einmal.",
									)}
								</AlertDescription>
							</Alert>
						) : null}
						{where.places.length > 1 ? (
							<Select
								value={where.place?.id}
								onValueChange={(id) => where.choose(id ?? undefined)}
							>
								<SelectTrigger aria-label="Workspace">
									<SelectValue>{where.place?.name}</SelectValue>
								</SelectTrigger>
								<SelectContent>
									{where.places.map(({ id, name }) => (
										<SelectItem key={id} value={id}>
											{name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						) : null}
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
								{germanCopy("Attach before sending", "Vor dem Senden anhängen")}
								: {files.map(inputLabel).join(", ")}
							</Text>
						) : null}
						<DialogFooter>
							<Button type="submit" disabled={where.checking || where.failed}>
								{germanCopy("Open chat", "Chat öffnen")}
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>
		</>
	);
}
