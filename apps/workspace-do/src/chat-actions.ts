import type { WorkspaceChatActionName } from "@tedix/api-contract/schemas/workspace-chat-action";
import type { MethodPolicy } from "@tedix/agent-governance/wrap-binding";

/**
 * How each template, app run, file comment, sharing and website action is decided:
 * - `read` runs.
 * - `change` follows the chat's approval mode, like any workspace change.
 * - `ask` waits for the person in every mode: it publishes, removes, reaches
 *   an outside service, or sets something up beyond this workspace.
 */
export type ChatActionGate = "read" | "change" | "ask";

const CHAT_ACTIONS: Record<
	WorkspaceChatActionName,
	{
		gate: ChatActionGate;
		/** Organization data other people in a shared workspace may not hold. */
		privateOnly?: true;
	}
> = {
	"apps.starters": { gate: "read", privateOnly: true },
	"apps.template": { gate: "read" },
	"apps.addTemplate": { gate: "change" },
	"apps.templateUpdate": { gate: "read" },
	"apps.prepareTemplateUpdate": { gate: "change" },
	"apps.runHistory": { gate: "read" },
	"apps.triggers": { gate: "read" },
	// Automatic runs are a person's switch, on or off: their answer on the
	// card is the decision.
	"apps.setTrigger": { gate: "ask" },
	"apps.deleteArchived": { gate: "ask" },
	"blueprints.gallery": { gate: "read" },
	"blueprints.galleryPage": { gate: "read" },
	"blueprints.list": { gate: "read", privateOnly: true },
	"blueprints.get": { gate: "read", privateOnly: true },
	"blueprints.versions": { gate: "read", privateOnly: true },
	"blueprints.check": { gate: "read" },
	"blueprints.install": { gate: "ask" },
	"blueprints.installFromGallery": { gate: "ask" },
	"blueprints.saveWorkspace": { gate: "change" },
	"blueprints.publish": { gate: "ask", privateOnly: true },
	"blueprints.setVisibility": { gate: "ask", privateOnly: true },
	"blueprints.archive": { gate: "ask", privateOnly: true },
	"blueprints.restore": { gate: "ask", privateOnly: true },
	"blueprints.deleteArchived": { gate: "ask", privateOnly: true },
	"blueprints.exportFile": { gate: "read", privateOnly: true },
	"blueprints.importFile": { gate: "change", privateOnly: true },
	"outputs.comments": { gate: "read" },
	"outputs.comment": { gate: "change" },
	"outputs.resolveComment": { gate: "change" },
	"sharing.people": { gate: "read" },
	// The Share dialog adds at once and asks before it removes.
	"sharing.addPerson": { gate: "change" },
	"sharing.removePerson": { gate: "ask" },
	"sharing.clientShares": { gate: "read" },
	"sharing.previewClientShare": { gate: "read" },
	"sharing.previewClientFile": { gate: "read" },
	"sharing.grantClientShare": { gate: "ask" },
	"sharing.revokeClientShare": { gate: "ask" },
	"sites.list": { gate: "read", privateOnly: true },
	"sites.createWebsite": { gate: "ask", privateOnly: true },
	"sites.pages": { gate: "read", privateOnly: true },
	"sites.pageDraft": { gate: "read", privateOnly: true },
	"sites.editPageDraft": { gate: "change", privateOnly: true },
	"sites.previewPageDraft": { gate: "read", privateOnly: true },
	"sites.publishPage": { gate: "ask", privateOnly: true },
	"sites.upsertDocsSite": { gate: "ask", privateOnly: true },
	"sites.importRepository": { gate: "ask", privateOnly: true },
	"sites.domain": { gate: "read", privateOnly: true },
	"sites.connectDomain": { gate: "ask", privateOnly: true },
	"sites.verifyDomain": { gate: "ask", privateOnly: true },
	"sites.removeDomain": { gate: "ask", privateOnly: true },
	"sites.docs": { gate: "read", privateOnly: true },
	"sites.buildDocs": { gate: "change", privateOnly: true },
	"sites.previewDocs": { gate: "read", privateOnly: true },
	"sites.publishDocs": { gate: "ask", privateOnly: true },
	"sites.rollbackDocs": { gate: "ask", privateOnly: true },
	"sites.docsChange": { gate: "read", privateOnly: true },
	"sites.previewDocsChange": { gate: "change", privateOnly: true },
	"sites.commitDocsChange": { gate: "ask", privateOnly: true },
	"sites.searchAnalytics": { gate: "read", privateOnly: true },
	"sites.indexing": { gate: "read", privateOnly: true },
	"sites.sitemaps": { gate: "read", privateOnly: true },
	"sites.submitSitemap": { gate: "ask", privateOnly: true },
	"sites.readiness": { gate: "read", privateOnly: true },
	"sites.contentSources": { gate: "read", privateOnly: true },
	"sites.addContentSource": { gate: "change", privateOnly: true },
	"sites.refreshContentSource": { gate: "change", privateOnly: true },
	"sites.removeContentSource": { gate: "ask", privateOnly: true },
};

export const CHAT_ACTION_POLICY: Record<ChatActionGate, MethodPolicy> = {
	read: { riskTier: "read", blastRadius: "none" },
	change: { riskTier: "bounded_write", blastRadius: "single_resource" },
	ask: {
		riskTier: "high_impact_write",
		blastRadius: "tenant",
		destructive: true,
	},
};

export function chatActionGate(
	binding: string,
	method: string,
): ChatActionGate | undefined {
	const name = `${binding}.${method}`;
	return Object.hasOwn(CHAT_ACTIONS, name)
		? CHAT_ACTIONS[name as WorkspaceChatActionName].gate
		: undefined;
}

export function chatActionNeedsPrivateWorkspace(name: WorkspaceChatActionName) {
	return CHAT_ACTIONS[name].privateOnly === true;
}

export type ChatActionBinding =
	| "apps"
	| "blueprints"
	| "outputs"
	| "sharing"
	| "sites";

/** The method names one binding offers, in declared order. */
export function chatActionMethods(binding: ChatActionBinding) {
	return (Object.keys(CHAT_ACTIONS) as WorkspaceChatActionName[])
		.filter((name) => name.startsWith(`${binding}.`))
		.map((name) => name.slice(binding.length + 1));
}
