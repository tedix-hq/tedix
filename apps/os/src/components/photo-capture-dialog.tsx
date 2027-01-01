import { Microphone } from "@phosphor-icons/react";
import { useRouterState } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { toast } from "@/components/kumo/toast";
import { DictationCapture } from "@/components/composer-dictation";
import { OperationPicker } from "@/components/operation-picker";
import {
	type Capture,
	CAPTURE_SAVED_TOAST,
	type CaptureScope,
	discardCapture,
	saveCapture,
} from "@/lib/capture-outbox";
import { matchOsPage } from "@/lib/os-navigation";
import { proposeCapture, withoutLocation } from "@/lib/photo-capture";
import { useCaptureChoices } from "@/lib/use-capture-choices";
import {
	appendVoiceTranscript,
	dictationSupported,
	useComposerDictation,
} from "@/lib/use-composer-dictation";
import { germanCopy } from "@/shared/os-copy-de";

const LAST_WORKSPACE = "tedix:capture-workspace";

function lastWorkspace() {
	try {
		return localStorage.getItem(LAST_WORKSPACE) ?? undefined;
	} catch {
		return undefined;
	}
}

export function PhotoCaptureDialog({
	photo,
	waiting,
	scope,
	onSaved,
	onClose,
}: {
	/** A photo just taken or chosen. */
	photo?: File;
	/** Without a new photo: the captures this device still has to send. */
	waiting?: Capture[];
	scope: CaptureScope;
	onSaved: () => void;
	onClose: () => void;
}) {
	const [editing, setEditing] = useState<Capture>();
	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent>
				{photo || editing ? (
					<CaptureForm
						key={editing?.id ?? "new"}
						photo={photo}
						capture={editing}
						scope={scope}
						onSaved={onSaved}
						onClose={onClose}
					/>
				) : (
					<WaitingList
						captures={waiting ?? []}
						onEdit={setEditing}
						onSend={onSaved}
						onClose={onClose}
					/>
				)}
			</DialogContent>
		</Dialog>
	);
}

function usePreview(photo: Blob) {
	const [url, setUrl] = useState<string>();
	useEffect(() => {
		const made = URL.createObjectURL(photo);
		setUrl(made);
		return () => URL.revokeObjectURL(made);
	}, [photo]);
	return url;
}

function CaptureForm({
	photo,
	capture,
	scope,
	onSaved,
	onClose,
}: {
	photo?: File;
	capture?: Capture;
	scope: CaptureScope;
	onSaved: () => void;
	onClose: () => void;
}) {
	const preview = usePreview(photo ?? capture!.photo);
	const { canAssign, people, workspaces } = useCaptureChoices(true);
	const pathname = useRouterState({
		select: ({ location }) => location.pathname,
	});
	const page = matchOsPage(pathname);
	const [sentence, setSentence] = useState(capture?.sentence ?? "");
	// Proposed from the sentence until the person chooses something else.
	const [chosenTitle, setTitle] = useState(capture?.title);
	const [chosenWorkspace, setWorkspace] = useState(capture?.workspaceId);
	const [chosenOwner, setOwner] = useState(
		capture ? (capture.ownerId ?? "") : undefined,
	);
	const [keepLocation, setKeepLocation] = useState(false);
	const [saving, setSaving] = useState(false);
	const [problem, setProblem] = useState<string>();
	const [canDictate] = useState(dictationSupported);
	const dictation = useComposerDictation((text) =>
		setSentence((current) => appendVoiceTranscript(current, text)),
	);
	const proposed = proposeCapture(sentence, {
		workspaces,
		people: canAssign ? people : [],
		currentWorkspaceId:
			page?.page.id === "workspace" ? page.params.workspaceId : undefined,
		lastWorkspaceId: lastWorkspace(),
	});
	const title = chosenTitle ?? proposed.title;
	const workspaceId = chosenWorkspace ?? proposed.workspaceId;
	const ownerId = chosenOwner ?? proposed.ownerId ?? "";
	const ready = !!title.trim() && !saving && dictation.phase === "idle";

	const save = async () => {
		if (!ready) return;
		setSaving(true);
		setProblem(undefined);
		let kept = capture?.photo;
		let filename = capture?.filename;
		if (photo) {
			try {
				kept = keepLocation ? photo : await withoutLocation(photo);
				filename = keepLocation
					? photo.name
					: `photo-${new Date().toISOString().slice(0, 16).replace(":", "-")}.jpg`;
			} catch {
				setSaving(false);
				setProblem(
					germanCopy(
						"This photo's location could not be removed. Choose another photo, or keep the location.",
						"Der Standort konnte nicht aus dem Foto entfernt werden. Wähle ein anderes Foto oder behalte den Standort.",
					),
				);
				return;
			}
		}
		try {
			await saveCapture({
				...scope,
				id: capture?.id ?? crypto.randomUUID(),
				createdAt: capture?.createdAt ?? Date.now(),
				workItemId: capture?.workItemId,
				upload: capture?.upload,
				sentence: sentence.trim(),
				title: title.trim().slice(0, 500),
				workspaceId,
				ownerId: ownerId || undefined,
				photo: kept!,
				filename: filename!,
				keepLocation: capture?.keepLocation ?? keepLocation,
			});
		} catch {
			setSaving(false);
			setProblem(
				germanCopy(
					"The photo could not be saved on this device. Free some space and try again.",
					"Das Foto konnte nicht auf diesem Gerät gespeichert werden. Schaffe Platz und versuche es erneut.",
				),
			);
			return;
		}
		try {
			if (workspaceId) localStorage.setItem(LAST_WORKSPACE, workspaceId);
		} catch {}
		if (!navigator.onLine)
			toast.message(
				germanCopy(
					"Saved on this device. It is sent when you're back online.",
					"Auf diesem Gerät gespeichert. Es wird gesendet, sobald du online bist.",
				),
				{ id: CAPTURE_SAVED_TOAST },
			);
		onSaved();
		onClose();
	};

	return (
		<form
			className="grid min-w-0 gap-3"
			onSubmit={(event) => {
				event.preventDefault();
				void save();
			}}
		>
			<DialogHeader>
				<DialogTitle>{germanCopy("Photo task", "Foto-Aufgabe")}</DialogTitle>
				<DialogDescription className="sr-only">
					{germanCopy(
						"Say what this is, then create the task.",
						"Beschreibe das Foto und erstelle die Aufgabe.",
					)}
				</DialogDescription>
			</DialogHeader>
			{preview ? (
				<img
					src={preview}
					alt={germanCopy("The photo to add", "Das neue Foto")}
					className="max-h-40 w-full rounded-lg bg-kumo-tint object-contain"
				/>
			) : null}
			{dictation.phase === "idle" ? (
				<div className="flex min-w-0 items-end gap-2">
					<Textarea
						aria-label={germanCopy("What is this?", "Was ist das?")}
						placeholder={germanCopy("What is this?", "Was ist das?")}
						rows={2}
						autoFocus
						className="min-w-0 flex-1"
						value={sentence}
						onChange={(event) => setSentence(event.target.value)}
						onKeyDown={(event) => {
							if (
								event.key === "Enter" &&
								!event.shiftKey &&
								!event.nativeEvent.isComposing
							) {
								event.preventDefault();
								void save();
							}
						}}
					/>
					{canDictate ? (
						<Button
							type="button"
							size="icon"
							variant="outline"
							className="pointer-coarse:size-11"
							aria-label={germanCopy("Start dictation", "Diktat starten")}
							onClick={() => void dictation.start()}
						>
							<Microphone aria-hidden size={18} />
						</Button>
					) : null}
				</div>
			) : (
				<DictationCapture dictation={dictation} />
			)}
			{dictation.error ? (
				<Text role="label" tone="error" aria-live="polite">
					{dictation.error}
				</Text>
			) : null}
			<div className="grid gap-1.5">
				<Label htmlFor="photo-task-title">{germanCopy("Title", "Titel")}</Label>
				<Input
					id="photo-task-title"
					aria-label={germanCopy("Title", "Titel")}
					value={title}
					maxLength={500}
					onChange={(event) => setTitle(event.target.value)}
				/>
			</div>
			<div className="flex min-w-0 flex-wrap gap-2">
				<OperationPicker
					label={germanCopy("Workspace", "Arbeitsbereich")}
					options={[
						...workspaces.map(({ id, name }) => ({ value: id, label: name })),
						{
							value: "",
							label: germanCopy("No workspace", "Kein Arbeitsbereich"),
						},
					]}
					value={workspaceId ?? ""}
					onSelect={setWorkspace}
				/>
				{canAssign ? (
					<OperationPicker
						label={germanCopy("Owner", "Zuständig")}
						options={[
							{ value: "", label: germanCopy("Owner: me", "Zuständig: ich") },
							...people.map(({ id, name }) => ({ value: id, label: name })),
						]}
						value={ownerId}
						onSelect={setOwner}
					/>
				) : null}
			</div>
			{photo ? (
				<Checkbox
					label={germanCopy(
						"Keep location data",
						"Standortdaten im Foto behalten",
					)}
					checked={keepLocation}
					onCheckedChange={setKeepLocation}
				/>
			) : null}
			{problem ? (
				<Text role="label" tone="error" aria-live="polite">
					{problem}
				</Text>
			) : null}
			<DialogFooter>
				<Button type="button" variant="outline" onClick={onClose}>
					{germanCopy("Cancel", "Abbrechen")}
				</Button>
				<Button type="submit" disabled={!ready} loading={saving}>
					{germanCopy("Create task", "Aufgabe erstellen")}
				</Button>
			</DialogFooter>
		</form>
	);
}

function WaitingList({
	captures,
	onEdit,
	onSend,
	onClose,
}: {
	captures: Capture[];
	onEdit: (capture: Capture) => void;
	onSend: () => void;
	onClose: () => void;
}) {
	return (
		<>
			<DialogHeader>
				<DialogTitle>
					{germanCopy("Not sent yet", "Noch nicht gesendet")}
				</DialogTitle>
				<DialogDescription>
					{germanCopy(
						"These photo tasks are saved on this device and are sent when Tedix can be reached. Signing out deletes them.",
						"Diese Foto-Aufgaben sind auf diesem Gerät gespeichert und werden gesendet, sobald Tedix erreichbar ist. Beim Abmelden werden sie gelöscht.",
					)}
				</DialogDescription>
			</DialogHeader>
			<ul className="m-0 grid list-none gap-3 p-0">
				{captures.map((capture) => (
					<li key={capture.id} className="grid min-w-0 gap-1">
						<Text as="span">{capture.title}</Text>
						<Text role="caption" tone={capture.error ? "error" : "secondary"}>
							{capture.error ??
								germanCopy("Waiting to send", "Wartet auf das Senden")}
						</Text>
						<div className="flex gap-2">
							{capture.error ? (
								<>
									<Button
										type="button"
										size="sm"
										variant="outline"
										className="pointer-coarse:min-h-11"
										onClick={() =>
											void saveCapture({ ...capture, error: undefined }).then(
												onSend,
											)
										}
									>
										{germanCopy("Try again", "Erneut versuchen")}
									</Button>
									{capture.workItemId ? null : (
										<Button
											type="button"
											size="sm"
											variant="outline"
											className="pointer-coarse:min-h-11"
											onClick={() => onEdit(capture)}
										>
											{germanCopy("Edit", "Bearbeiten")}
										</Button>
									)}
								</>
							) : null}
							<Button
								type="button"
								size="sm"
								variant="ghost"
								className="pointer-coarse:min-h-11"
								onClick={() => void discardCapture(capture.id)}
							>
								{germanCopy("Delete", "Löschen")}
							</Button>
						</div>
					</li>
				))}
			</ul>
			{captures.length ? null : (
				<Text tone="secondary">
					{germanCopy("Nothing is waiting.", "Nichts wartet.")}
				</Text>
			)}
			<DialogFooter>
				<Button type="button" variant="outline" onClick={onClose}>
					{germanCopy("Close", "Schließen")}
				</Button>
			</DialogFooter>
		</>
	);
}
