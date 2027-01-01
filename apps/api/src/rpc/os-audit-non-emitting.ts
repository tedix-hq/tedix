/**
 * Mutating OS procedures that deliberately write no audit row, each with the
 * reason. This is the other half of the coverage gate: a verb is either
 * registered above or named here, so `os-audit.coverage.test.ts` turns red on
 * anything new and nothing can ship un-decided. Keyed exactly like the
 * registries (dotted contract path without the namespace segment).
 */
/**
 * Keys are DOMAIN-QUALIFIED (`<contractName>.<leafPath>`). A bare leaf path
 * would excuse that path in EVERY OS contract at once, so a future
 * `osShares.resolve` would inherit `osTenant.resolve`'s excuse silently — the
 * precise class of silent exemption this allowlist exists to prevent.
 * @internal
 */
export const OS_AUDIT_NON_EMITTING: Readonly<Record<string, string>> = {
	"osWorkspaces.blueprints.previewApply":
		"read-only provisioning plan; creates no resources",
	"osWorkspaces.customerPages.get":
		"read-only customer page; a POST only for its typed input",
	"osWorkspaces.inspections.start":
		"the handler writes os.workspace.inspected itself and fails when it cannot: that row is the inspection",
	"osWorkspaces.workspaces.previewArchivedCleanup":
		"read-only cleanup preview; dryRun is forced and nothing is deleted",
	"osShares.shares.previewChange":
		"read-only preview of who a share change would affect; changes nothing",
	"osShares.shares.client.preview": "read-only preview of a file selection",
	"osShares.shares.client.previewFile":
		"read-only preview of one selected file",
	"osShares.shares.people.add":
		"runs shares.create and shares.invitees.add, which write the audit rows",
	"osShares.shares.people.remove":
		"runs shares.invitees.remove, which writes the audit row",
	// Presentation-only, per-user, and not org state: favorites and recency live
	// in user_configs and govern nothing.
	"osWorkspaces.workspacePreferences.setFavorite":
		"personal presentation preference",
	"osWorkspaces.workspacePreferences.touch": "personal recency ping",
	// Draft churn: a live collaborative session updates the preview many times a
	// minute. The governance events are create / accept / reject / merge, which
	// all emit.
	"osWorkspaces.collaboration.updatePreview":
		"non-canonical draft preview churn",
	// POST-shaped read: renders the current revision and stores bytes in R2;
	// nothing in the domain changes.
	"osWorkspaces.outputs.export": "render-only, mutates no OS state",
	// Stores image bytes beside the file. The file itself changes only when a
	// saved revision names the image, and that revision write is audited.
	"osWorkspaces.outputs.uploadImage":
		"stores an image no revision names yet; the revision write is the audited change",
	// POST-shaped read on the edge routing path: the OS Worker asks whether a
	// hostname is a provisioned tenant. It mutates nothing, runs before any
	// caller identity exists, and has no org to scope a row to — auditing it
	// would write a row per cold request with no actor.
	"osTenant.resolve": "hostname routing lookup, no org scope, no mutation",
};
