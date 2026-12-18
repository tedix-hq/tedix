import { canManageBrowserEgress } from "@tedix/api-contract/schemas/tedi-browser-policy";
import type {
	QuietHours,
	SelfImprovementPolicy,
	TediBudgets,
} from "@tedix/api-contract/schemas/tedi-config";
import { BrowserConsoleSignIn } from "@/components/browser-console-sign-in";
import { SettingsSection } from "@/components/kumo/page";
import { ToolPolicySettingsForm } from "@/components/tedi-tool-policy-form";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { GovernanceSettingsForm } from "./tedi-governance-settings-form";
import { prettyJson } from "./tedi-settings-config";
import type { TediSettingsEditorProps } from "./tedi-settings-update";

export function TediGovernanceSettings({
	tedi,
	disabled,
	onSave,
}: TediSettingsEditorProps) {
	const authority = useOsOperationalContext().data?.authority;
	const canManageEgress = canManageBrowserEgress(
		authority?.authType,
		authority?.role,
	);

	return (
		<SettingsSection heading="Approvals and limits">
			<BrowserConsoleSignIn
				policy={tedi.toolPolicy}
				disabled={disabled || !canManageEgress}
				onChange={(toolPolicy) => onSave({ toolPolicy })}
			/>
			<ToolPolicySettingsForm
				policy={tedi.toolPolicy}
				disabled={disabled}
				canManageEgress={canManageEgress}
				onSave={(toolPolicy) => onSave({ toolPolicy })}
			/>
			<GovernanceSettingsForm
				values={{
					learningPolicyJson: prettyJson(tedi.selfImprovementPolicy),
					budgetsJson: prettyJson(tedi.budgets),
					quietHoursJson: prettyJson(tedi.quietHours),
				}}
				disabled={disabled}
				onSave={(value) =>
					onSave({
						selfImprovementPolicy: JSON.parse(
							value.learningPolicyJson,
						) as SelfImprovementPolicy,
						budgets: JSON.parse(value.budgetsJson) as TediBudgets,
						quietHours: JSON.parse(value.quietHoursJson) as QuietHours,
					})
				}
			/>
		</SettingsSection>
	);
}
