import {
	TASK_FILE_LIMIT,
	type TaskFile,
} from "@tedix/api-contract/schemas/task-files";
import { useRef, useState } from "react";
import { germanCopy } from "@/shared/os-copy-de";
import { osApi } from "./api";
import { errorMessage } from "./orpc-error";
import { uploadProblem, uploadTaskFile } from "./workspace-file-upload";

export interface PickedTaskFile {
	id: string;
	file: File;
	/** Percent sent; absent while the file is only on this device. */
	progress?: number;
	/** The connection went; the upload goes on by itself. */
	waiting?: boolean;
	error?: string;
}

/**
 * Files chosen for a task or comment that is not saved yet. They stay on this
 * device until `uploadTo`, so a form closed halfway leaves nothing behind.
 */
export function usePickedTaskFiles() {
	const [picked, setPicked] = useState<PickedTaskFile[]>([]);
	const [notice, setNotice] = useState<string | null>(null);
	/** Already on the task, so a second try does not upload them again. */
	const uploaded = useRef(
		new Map<string, { workItemId: string; file: TaskFile }>(),
	);
	const patch = (id: string, change: Partial<PickedTaskFile>) =>
		setPicked((rows) =>
			rows.map((row) => (row.id === id ? { ...row, ...change } : row)),
		);
	return {
		picked,
		notice,
		add: (files: File[]) => {
			const notices: string[] = [];
			const usable = files.filter((file) => {
				const problem = uploadProblem(file);
				if (problem) notices.push(`${file.name}: ${problem}`);
				return !problem;
			});
			const room = Math.max(0, TASK_FILE_LIMIT - picked.length);
			if (usable.length > room)
				notices.push(
					germanCopy(
						`You can add up to ${TASK_FILE_LIMIT} files at a time.`,
						`Du kannst bis zu ${TASK_FILE_LIMIT} Dateien auf einmal hinzufügen.`,
					),
				);
			setNotice(notices.join(" ") || null);
			setPicked((rows) => [
				...rows,
				...usable
					.slice(0, room)
					.map((file) => ({ id: crypto.randomUUID(), file })),
			]);
		},
		remove: (id: string) => {
			setNotice(null);
			setPicked((rows) => rows.filter((row) => row.id !== id));
			const saved = uploaded.current.get(id);
			if (!saved) return;
			uploaded.current.delete(id);
			void osApi.workItems
				.removeTaskFile({
					workItemId: saved.workItemId,
					fileId: saved.file.fileId,
				})
				.catch(() => undefined);
		},
		clear: () => {
			uploaded.current.clear();
			setNotice(null);
			setPicked([]);
		},
		/** Uploads every file; one that fails leaves the others alone. */
		uploadTo: async (workItemId: string) => {
			const files: TaskFile[] = [];
			const failed: string[] = [];
			const results = await Promise.all(
				picked.map(async ({ id, file }) => {
					const earlier = uploaded.current.get(id);
					if (earlier) return earlier.file;
					patch(id, { progress: 0, error: undefined });
					try {
						const saved = await uploadTaskFile(
							workItemId,
							file,
							(progress) => patch(id, { progress }),
							{ onWaiting: (waiting) => patch(id, { waiting }) },
						);
						uploaded.current.set(id, { workItemId, file: saved });
						return saved;
					} catch (error) {
						patch(id, {
							progress: undefined,
							waiting: false,
							error: errorMessage(
								error,
								germanCopy(
									"The file could not be uploaded.",
									"Die Datei konnte nicht hochgeladen werden.",
								),
							),
						});
						failed.push(file.name);
						return null;
					}
				}),
			);
			for (const file of results) if (file) files.push(file);
			return { files, failed };
		},
	};
}

export type PickedTaskFiles = ReturnType<typeof usePickedTaskFiles>;
