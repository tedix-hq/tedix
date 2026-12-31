import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";

export async function replaceAppRuntimeOutput(input: {
	workspaceId: string;
	outputId: string;
	content: OsOutputContent;
	expectedRevision: number;
	expectedRevisionId?: string;
}) {
	const { osApi } = await import("./api");
	return osApi.osWorkspaces.outputs.revise({
		outputId: input.outputId,
		expectedWorkspaceId: input.workspaceId,
		content: input.content,
		expectedRevision: input.expectedRevision,
		...(input.expectedRevisionId && {
			expectedRevisionId: input.expectedRevisionId,
		}),
		note: "Saved from workspace app",
	});
}
