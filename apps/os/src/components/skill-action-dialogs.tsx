import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { useEffect, useState } from "react";
import { FormSelect } from "@/components/forms/form-select";
import { FormTextarea } from "@/components/forms/form-textarea";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/kumo/alert-dialog";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { FormField } from "@/components/kumo/forms/form-field";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Link } from "@/components/kumo/link";
import { KumoSelect, SelectItem } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { SkillDuplicateDialog } from "@/components/skill-duplicate-dialog";
import { SkillRunFields } from "@/components/skill-run-fields";
import type { SkillActions } from "@/components/use-skill-actions";
import { errorMessage, orpcErrorReason } from "@/lib/orpc-error";

export function SkillActionDialogs({
	skill,
	actions,
}: {
	skill: SkillEntry;
	actions: SkillActions;
}) {
	const {
		skillId,
		roster,
		dialogOpen,
		setDialogOpen,
		testRun,
		runFields,
		fieldValues,
		setFieldValues,
		fieldErrors,
		folderDialogOpen,
		setFolderDialogOpen,
		folderDraft,
		setFolderDraft,
		duplicateOpen,
		setDuplicateOpen,
		folders,
		turnOffOpen,
		setTurnOffOpen,
		archiveOpen,
		setArchiveOpen,
		blockingUsers,
		runNow,
		runForm,
		moveSkill,
		turnOff,
		archive,
	} = actions;
	const [parametersOpen, setParametersOpen] = useState(false);
	useEffect(() => {
		if (dialogOpen)
			setParametersOpen(runForm.getFieldValue("paramsText") !== "{}");
	}, [dialogOpen, runForm]);
	return (
		<>
			{duplicateOpen ? (
				<SkillDuplicateDialog
					skillId={skillId}
					sourceTitle={skill.title}
					onClose={() => setDuplicateOpen(false)}
				/>
			) : null}

			<AlertDialog open={turnOffOpen} onOpenChange={setTurnOffOpen}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Turn off {skill.title}?</AlertDialogTitle>
						<AlertDialogDescription>
							It stops running on its schedule. You can turn it back on later.
						</AlertDialogDescription>
					</AlertDialogHeader>
					{turnOff.error ? (
						<Text role="label" tone="error">
							{errorMessage(
								turnOff.error,
								"The skill could not be turned off.",
							)}
						</Text>
					) : null}
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction
							variant="destructive"
							disabled={turnOff.isPending}
							onClick={(event) => {
								event.preventDefault();
								turnOff.mutate();
							}}
						>
							{turnOff.isPending ? "Turning off…" : "Turn off"}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>

			<AlertDialog open={archiveOpen} onOpenChange={setArchiveOpen}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Archive {skill.title}?</AlertDialogTitle>
						<AlertDialogDescription>
							It leaves the skill list and its schedule stops. You can restore
							it later from the archived list.
						</AlertDialogDescription>
					</AlertDialogHeader>
					{blockingUsers.length > 0 ? (
						<div className="grid gap-2">
							<Text role="body">These stop working if you archive it:</Text>
							<ul
								aria-label="Stops working if archived"
								className="m-0 grid list-disc gap-1 ps-5 type-tedix-body"
							>
								{blockingUsers.map((user) => (
									<li key={user.key} className="wrap-anywhere">
										{user.label}
									</li>
								))}
							</ul>
						</div>
					) : null}
					{archive.error ? (
						<Text role="label" tone="error">
							{errorMessage(archive.error, "The skill could not be archived.")}
						</Text>
					) : null}
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction
							variant="destructive"
							disabled={archive.isPending}
							onClick={(event) => {
								event.preventDefault();
								archive.mutate();
							}}
						>
							{archive.isPending
								? "Archiving…"
								: blockingUsers.length > 0
									? "Archive anyway"
									: "Archive"}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>

			<Dialog open={folderDialogOpen} onOpenChange={setFolderDialogOpen}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Move {skill.title}</DialogTitle>
						<DialogDescription>
							Only the folder changes. Leave it blank to move the skill out of
							its folder.
						</DialogDescription>
					</DialogHeader>
					<form
						className="grid gap-4"
						onSubmit={(event) => {
							event.preventDefault();
							moveSkill.mutate(folderDraft.trim() || null);
						}}
					>
						<div className="grid gap-1.5">
							<Label htmlFor="skill-folder-path">Destination folder</Label>
							<Input
								id="skill-folder-path"
								value={folderDraft}
								onChange={(event) => setFolderDraft(event.target.value)}
								placeholder="for example reddit/reports"
								pattern="[a-z0-9]+(?:-[a-z0-9]+)*(?:/[a-z0-9]+(?:-[a-z0-9]+)*)*"
								maxLength={255}
							/>
						</div>
						{folders.length ? (
							<KumoSelect<string>
								aria-label="Choose an existing folder"
								placeholder="Choose an existing folder"
								value={null}
								onValueChange={(folder) => {
									if (folder) setFolderDraft(folder);
								}}
							>
								{folders.map((folder) => (
									<KumoSelect.Option key={folder} value={folder}>
										{folder}
									</KumoSelect.Option>
								))}
							</KumoSelect>
						) : null}
						{moveSkill.error ? (
							<div role="alert">
								<Text role="label" tone="error">
									{errorMessage(
										moveSkill.error,
										"The skill could not be moved.",
									)}
								</Text>
							</div>
						) : null}
						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								onClick={() => setFolderDialogOpen(false)}
							>
								Cancel
							</Button>
							<Button type="submit" disabled={moveSkill.isPending}>
								{moveSkill.isPending ? "Moving…" : "Move skill"}
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>

			<Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>
							{testRun ? `Test run of ${skill.title}` : `Run ${skill.title}`}
						</DialogTitle>
						<DialogDescription>
							{testRun
								? "Runs it once with this tedi’s permissions. A test can make the same changes as a normal run. Once it passes, the skill turns on."
								: "Runs this skill with the selected tedi’s permissions."}
						</DialogDescription>
					</DialogHeader>
					<form
						className="grid gap-4"
						onSubmit={(event) => {
							event.preventDefault();
							void runForm.handleSubmit().then(() => {
								if (runForm.getFieldMeta("paramsText")?.errors.length)
									setParametersOpen(true);
							});
						}}
					>
						<FormField form={runForm} name="tediId" label="Run as">
							{(field, meta) => (
								<FormSelect
									field={field}
									{...meta}
									placeholder="Select a tedi"
									items={(roster.data?.data ?? []).map((tedi) => ({
										value: tedi.id,
										label: tedi.name,
									}))}
								>
									{(roster.data?.data ?? []).map((tedi) => (
										<SelectItem key={tedi.id} value={tedi.id}>
											{tedi.name}
										</SelectItem>
									))}
								</FormSelect>
							)}
						</FormField>
						{runFields.length > 0 ? (
							<SkillRunFields
								fields={runFields}
								values={fieldValues}
								errors={fieldErrors}
								onChange={(name, value) =>
									setFieldValues((current) => ({ ...current, [name]: value }))
								}
							/>
						) : (
							<Collapsible
								open={parametersOpen}
								onOpenChange={setParametersOpen}
							>
								<CollapsibleDefaultTrigger>
									Optional parameters
								</CollapsibleDefaultTrigger>
								<CollapsibleDefaultContent keepMounted>
									<FormField
										form={runForm}
										name="paramsText"
										label="Parameters (JSON object)"
									>
										{(field, meta) => (
											<FormTextarea field={field} {...meta} rows={4} />
										)}
									</FormField>
								</CollapsibleDefaultContent>
							</Collapsible>
						)}
						{runNow.error ? (
							<div role="alert">
								<Text role="label" tone="error">
									{orpcErrorReason(runNow.error) === "tedi_paused" ? (
										<>
											This tedi is paused.{" "}
											<Link href="/team">Resume it in Team</Link>, then try
											again.
										</>
									) : testRun ? (
										"Couldn't start the test; check the selected tedi and try again."
									) : (
										errorMessage(runNow.error, "The run could not be started.")
									)}
								</Text>
							</div>
						) : null}
						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								onClick={() => setDialogOpen(false)}
							>
								Cancel
							</Button>
							<Button type="submit" disabled={runNow.isPending}>
								{runNow.isPending
									? "Starting…"
									: testRun
										? "Run test"
										: "Run now"}
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>
		</>
	);
}
