import { expect, it } from "vite-plus/test";
import { OFFICE_EDITOR_VERSIONS } from "../../../packages/api-contract/src/assets/office-editor-versions";
import clientShas from "../../../packages/api-contract/src/assets/office-editor-client-shas.json";
import { assertOfficeEditorVersion } from "./office-editor-build";

it("requires a new recorded version for a changed client", () => {
	const version = OFFICE_EDITOR_VERSIONS.document;
	const versions: Record<string, string> = clientShas.document;
	expect(() =>
		assertOfficeEditorVersion("document", versions[version]!),
	).not.toThrow();
	expect(() => assertOfficeEditorVersion("document", "a".repeat(64))).toThrow(
		"Bump its OFFICE_EDITOR_VERSIONS version",
	);
});
