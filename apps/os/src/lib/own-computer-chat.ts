import {
	isOwnPlanModelId,
	OWN_PLAN_MODELS,
	type OwnPlanModelId,
} from "@tedix/api-contract/schemas/runner-chat-turn";
import type { OwnPlanMiss } from "@tedix/api-contract/schemas/workspace-files";
import { WORKSPACE_PDF_EXTRACT_MAX_BYTES } from "@tedix/api-contract/utils/workspace-file-text";

/** What a reply on the person's own computer needs, said before they choose it. */
export const OWN_COMPUTER_NEEDS =
	"Tedix must be open and online on your computer.";

/** What Claude Code and Codex read and leave out, said before a person chooses them. */
export const OWN_PLAN_LIMITS =
	"It reads the chat with its pictures and documents, but can’t use your connected apps.";
/** The same for a model in LM Studio or Ollama. */
export const LOCAL_MODEL_LIMITS =
	"It reads the chat and attached documents, but can’t see pictures or use your connected apps.";
export const ownComputerLimits = (modelId: string | undefined) =>
	isOwnPlanModelId(modelId) ? OWN_PLAN_LIMITS : LOCAL_MODEL_LIMITS;

type ChatFile = { title: string; ownPlanMisses?: OwnPlanMiss };

const names = (files: readonly ChatFile[]) => {
	const titles = [...new Set(files.map(({ title }) => title))];
	return titles.length > 3
		? `${titles.slice(0, 3).join(", ")} and ${titles.length - 3} more`
		: new Intl.ListFormat("en").format(titles);
};

/** Names the files of a chat that a person's own plan misses, in whole or in part. */
export function ownPlanMissedFiles(
	files: readonly ChatFile[],
	plans: readonly OwnPlanModelId[],
): string {
	const missing = (miss: OwnPlanMiss) =>
		files.filter(({ ownPlanMisses }) => ownPlanMisses === miss);
	const [all, rest, scans] = [missing("all"), missing("rest"), missing("scan")];
	return [
		all.length ? `It can’t read ${names(all)}.` : "",
		rest.length ? `It reads only the start of ${names(rest)}.` : "",
		scans.length && plans.includes("codex")
			? `Codex can’t read ${names(scans)}, a scan without text.`
			: "",
	]
		.filter(Boolean)
		.join(" ");
}

/** Says before sending which PDFs a cloud agent gets no text of. It sees pictures. */
export function agentUnreadablePdfs(
	files: readonly ChatFile[],
	local: boolean,
): string {
	const missed = files.filter(
		({ title, ownPlanMisses }) =>
			/\.pdf$/i.test(title) &&
			(ownPlanMisses === "all" || ownPlanMisses === "scan"),
	);
	if (!missed.length) return "";
	// A local copy may have nothing that reads PDFs, so it gives no reason here.
	return local
		? `The agent can’t read ${names(missed)} on this copy of Tedix.`
		: `The agent can’t read ${names(missed)}. It reads selectable text in PDFs up to ${WORKSPACE_PDF_EXTRACT_MAX_BYTES / (1024 * 1024)} MiB.`;
}

/** Who answers a chat that runs on the person's own computer. */
export function ownComputerAnswers(modelId: string | undefined) {
	const agent = isOwnPlanModelId(modelId)
		? OWN_PLAN_MODELS[modelId].agent
		: "A model";
	return `${agent} on your computer answers this chat.`;
}
