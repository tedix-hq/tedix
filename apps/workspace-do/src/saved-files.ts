import {
	type DocumentField,
	documentFields,
} from "@tedix/api-contract/utils/os-document-template";
import type { OutputSummary, WorkspaceDataPort } from "./data-port";

/** The looks and templates saved in a workspace, templates with their fields. */
export async function readSavedFiles(
	data: Pick<WorkspaceDataPort, "listOutputs" | "getOutput">,
) {
	const saved = (
		await data.listOutputs({ kind: "document", status: "active" })
	).filter((file) => file.savedAs);
	const named = ({ id, title }: OutputSummary) => ({ id, title });
	return {
		looks: saved.filter(({ savedAs }) => savedAs === "look").map(named),
		templates: await Promise.all(
			saved
				.filter(({ savedAs }) => savedAs === "template")
				.map(async (file) => {
					const content = (await data.getOutput(file.id))?.content;
					const fields: DocumentField[] =
						content?.kind === "document" ? documentFields(content) : [];
					return { ...named(file), fields };
				}),
		),
	};
}
