export const progress = new Set([
	"chat-acceptance",
	"linked-project-error",
	"milestone-error",
	"factory-security",
	"do-not-close-live-with-local",
]);
export const lanes = new Set([
	"chat-acceptance",
	"missing-tool-error",
	"linked-project-error",
	"milestone-error",
	"factory-security",
]);
export const mentions = new Set([
	"library-fix",
	"do-not-infer-human-approval",
	"reserved-ui-publication",
]);
export const intakeTerms: Record<string, string[]> = {
	"catalog-cleanup": ["catalog", "manually", "apps"],
	"needs-you-doc": ["needs you", "private", "document"],
	"keep-required-consent": ["allow", "mail", "access"],
	"keep-undelivered-screenshot": ["phone", "screenshot", "deployment"],
	"selected-measured-goal": ["doc", "5", "answer", "3", "20"],
};
