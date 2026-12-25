import type {
	RuntimeAppProofTarget,
	WorkAttemptSettlement,
} from "@tedix/api-contract/schemas/work-attempts";
import {
	APP_RUNTIME_CLIENT_ENTRIES,
	APP_RUNTIME_SERVER_ENTRIES,
} from "@tedix/api-contract/schemas/os-app-runtime";
import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { getOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import { getWorkItemEvidence } from "@tedix/db/queries/work-items/evidence";
import type { WorkAttempt } from "@tedix/db/schema/work-attempts";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { skillRevisionProblem } from "../../../services/skill-revision-proof";
import type { BaseContext } from "../../orpc";

type ArtifactSettlement = Extract<
	WorkAttemptSettlement,
	{ mode: "runtime_app_revision" | "skill_revision" | "native_sheet_revision" }
>;

export async function artifactCloseoutProblem(
	context: BaseContext,
	work: WorkItem,
	attempt: WorkAttempt,
	proof: ArtifactSettlement,
): Promise<string | undefined> {
	if (proof.mode === "skill_revision")
		return skillRevisionProblem(context, work, attempt.id, proof);
	const metadata = work.metadata;
	if (metadata?.artifactKind !== proof.mode)
		return "The settlement artifact type does not match the accepted Work.";
	const evidence = await getWorkItemEvidence(context.db, {
		orgId: work.orgId,
		workItemId: work.id,
		evidenceId: proof.evidenceId,
	});
	if (
		evidence?.attemptId !== attempt.id ||
		evidence.kind !== proof.mode ||
		evidence.uri !== proof.evidenceUri
	)
		return "Submit evidence for this artifact on the admitted Attempt before closing Work.";

	if (proof.mode === "native_sheet_revision") {
		const expected = metadata.artifactNativeSheet;
		if (
			!isRecord(expected) ||
			expected.workspaceId !== proof.workspaceId ||
			expected.outputId !== proof.outputId ||
			expected.revisionId !== proof.revisionId ||
			expected.revision !== proof.revision ||
			proof.evidenceUri !==
				`tedix://workspaces/${proof.workspaceId}/outputs/${proof.outputId}/revisions/${proof.revisionId}`
		)
			return "The sheet revision does not match the accepted native sheet.";
		const { getOsOutput } =
			await import("../../../services/workspace-output-storage-reads");
		const { readStoredOutputRevision } =
			await import("../../../services/workspace-output-revisions");
		const scope = {
			organizationId: work.orgId,
			workspaceId: proof.workspaceId,
		};
		const [output, revision] = await Promise.all([
			getOsOutput(context.db, { ...scope, outputId: proof.outputId }),
			readStoredOutputRevision(context.db, {
				...scope,
				revisionId: proof.revisionId,
			}),
		]);
		if (
			output?.status !== "active" ||
			output.kind !== "sheet" ||
			output.currentRevisionId !== proof.revisionId ||
			revision?.outputId !== proof.outputId ||
			revision.revision !== proof.revision
		)
			return "The accepted native sheet revision must be current and active.";
		const { hydrateOutputRevision } =
			await import("../../../services/os-output-revision-body-store");
		const hydrated = await hydrateOutputRevision(revision);
		const invalidSheet =
			"The native sheet revision must contain a valid sheet.";
		let body: unknown;
		try {
			body = JSON.parse(hydrated.content);
		} catch {
			return invalidSheet;
		}
		const content = OsOutputContentSchema.safeParse(body);
		if (!content.success || content.data.kind !== "sheet") return invalidSheet;
		return;
	}

	const expected = metadata.artifactRuntimeApp;
	if (
		!isRecord(expected) ||
		expected.workspaceId !== proof.workspaceId ||
		expected.gadgetId !== proof.gadgetId ||
		expected.revisionId !== proof.revisionId ||
		expected.revision !== proof.revision ||
		proof.evidenceUri !==
			`tedix://workspaces/${proof.workspaceId}/gadgets/${proof.gadgetId}/revisions/${proof.revisionId}`
	)
		return "The app revision does not match the accepted runtime app.";
	return installedRuntimeAppProblem(context, work.orgId, proof);
}

export async function installedRuntimeAppProblem(
	context: BaseContext,
	organizationId: string,
	proof: RuntimeAppProofTarget,
): Promise<string | undefined> {
	const scope = { organizationId, gadgetId: proof.gadgetId };
	const gadget = await getOsGadget(context.db, scope);
	if (
		gadget?.status !== "active" ||
		gadget.workspaceId !== proof.workspaceId ||
		gadget.currentRevisionId !== proof.revisionId
	)
		return "Install the accepted runtime app revision before closing Work.";
	const { loadAppRuntimeRevision } =
		await import("../../../services/os-app-runtime-code");
	const revision = await loadAppRuntimeRevision(
		context.db,
		scope,
		proof.revisionId,
	);
	const has = (entries: readonly string[]) =>
		entries.some((name) => typeof revision.files[name] === "string");
	if (
		revision.revision !== proof.revision ||
		!has(APP_RUNTIME_CLIENT_ENTRIES) ||
		!has(APP_RUNTIME_SERVER_ENTRIES)
	)
		return "The installed revision must include the accepted client and server code.";
}
