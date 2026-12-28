import {
	APPROVED_SETTINGS_OPERATIONS,
	type WorkspaceSettingsAction,
	WorkspaceSettingsActionSchema,
	type WorkspaceSettingsInput,
	type WorkspaceSettingsOperation,
	type WorkspaceSettingsResult,
} from "@tedix/api-contract/schemas/workspace-settings";
import { redactSupportReport } from "@tedix/api-contract/utils/support-report";
import { CallNotApplied, callFailureText } from "./call-failure";
import type { WorkspaceScope } from "./env";
import { boundedEventInput } from "./event-ledger";

export const SETTINGS_UNAVAILABLE =
	"Settings work only in a message the signed-in person sent themself, in their own private workspace that nobody else can open. Nothing was read or changed. They can open Settings (/account/settings) instead.";

export interface SettingsService {
	workspaceSettings(
		input: WorkspaceSettingsInput,
	): Promise<WorkspaceSettingsResult>;
}

const needsCard: ReadonlySet<string> = new Set(APPROVED_SETTINGS_OPERATIONS);

/**
 * Checks one call before its step or card is shown. The card shows these
 * arguments whole, and a support request already without links' queries,
 * addresses and tokens, so the person approves exactly what is sent.
 */
export function settingsInput(
	operation: string,
	input: unknown,
	now = () => new Date().toISOString(),
): { input: unknown } | { error: string } {
	const support = operation === "requestSupport";
	const parsed = WorkspaceSettingsActionSchema.safeParse({
		operation,
		input: support
			? { observedAt: now(), ...(input as Record<string, unknown> | null) }
			: input,
	});
	if (!parsed.success) return { error: callFailureText(parsed.error) };
	let value: WorkspaceSettingsAction["input"] = parsed.data.input;
	if (parsed.data.operation === "requestSupport") {
		const { ticketId, expectedVersion, retest, ...text } = parsed.data.input;
		const clean = redactSupportReport({
			...text,
			origin: "agent",
			diagnosticRefs: [],
		});
		const { origin: _origin, diagnosticRefs: _refs, ...report } = clean;
		value = { ...report, ticketId, expectedVersion, retest };
	}
	// Undefined fields would make the stored card differ from its replay.
	value = JSON.parse(JSON.stringify(value));
	if (needsCard.has(operation) && boundedEventInput(value) !== value)
		return {
			error:
				"This is too long to show whole on the approval card. Shorten it to about 1,800 characters.",
		};
	return { input: value };
}

/**
 * The sender's settings, read or changed as them. The store checks first that
 * nobody else can open the workspace; the API checks the person, the
 * workspace and their access again on every call.
 */
export function personSettings(deps: {
	scope: WorkspaceScope;
	userId: string;
	turnId: string;
	/** The card this call was approved on. */
	approvalId?: string;
	onlyOpenableBySender: () => Promise<boolean>;
	api: SettingsService;
}) {
	return async (operation: WorkspaceSettingsOperation, input: unknown) => {
		if (!(await deps.onlyOpenableBySender()))
			throw new CallNotApplied(SETTINGS_UNAVAILABLE);
		const result = await deps.api.workspaceSettings({
			...deps.scope,
			userId: deps.userId,
			turnId: deps.turnId,
			...(deps.approvalId ? { approvalId: deps.approvalId } : {}),
			action: { operation, input } as WorkspaceSettingsInput["action"],
		});
		if (result.status === "refused") throw new CallNotApplied(result.message);
		return result.value;
	};
}
