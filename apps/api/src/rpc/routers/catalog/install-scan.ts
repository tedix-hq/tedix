export // =============================================================================
// TEMPLATE PROPAGATION
// =============================================================================

/**
 * Catalog-driven app_tools rewrites can add/remove/change tool rows, the
 * derived ui:// widget resources, and prompt-type rows in one pass, so
 * affected apps get all three list_changed notifications.
 */
const CATALOG_APP_INVENTORY_METHODS = [
	"notifications/tools/list_changed",
	"notifications/prompts/list_changed",
	"notifications/resources/list_changed",
] as const;
