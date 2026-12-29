import { APPROVAL_MODE_TEXT } from "@tedix/api-contract/utils/approval-holds";
import {
	APPROVAL_MODES,
	type ApprovalMode,
} from "@tedix/api-contract/schemas/workspace-agent-access";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import type { ApprovalModeState } from "@/lib/workspace-chat-protocol";
import { isLocalSession } from "@/lib/local-inference";

/**
 * How often the agent asks this person before acting in this workspace.
 * A mode looser than the workspace allows raises the workspace's limit when
 * picked (`onRaise`; the server checks the person may), so nobody has to open
 * the workspace's settings first. Without `onRaise` those modes are shown
 * disabled with the reason. The store remembers the pick for this person.
 */
export function ApprovalModePicker({
	state,
	onChange,
	onRaise,
	disabled,
}: {
	state: ApprovalModeState;
	onChange: (mode: ApprovalMode) => void;
	onRaise?: (mode: ApprovalMode) => void;
	disabled?: boolean;
}) {
	const highest = APPROVAL_MODES.indexOf(state.highest);
	return (
		<Select
			value={state.mode}
			onValueChange={(value) => {
				const mode = value as ApprovalMode;
				if (APPROVAL_MODES.indexOf(mode) > highest) onRaise?.(mode);
				else onChange(mode);
			}}
			disabled={disabled}
		>
			<SelectTrigger
				aria-label="Approval mode"
				data-chat-approval-mode=""
				className="workspace-chat-meta-button"
				size="sm"
				title={APPROVAL_MODE_TEXT[state.mode].description}
			>
				<SelectValue>{APPROVAL_MODE_TEXT[state.mode].label}</SelectValue>
			</SelectTrigger>
			<SelectContent>
				{APPROVAL_MODES.map((mode, index) => {
					const capped = index > highest;
					return (
						<SelectItem
							key={mode}
							value={mode}
							disabled={capped && !onRaise}
							title={APPROVAL_MODE_TEXT[mode].description}
						>
							<span className="grid">
								<span>{APPROVAL_MODE_TEXT[mode].label}</span>
								{capped ? (
									<span className="text-kumo-subtle type-tedix-caption">
										{onRaise
											? isLocalSession()
												? "Also raises the approval limit for this workspace"
												: "Also allows it for everyone in this workspace"
											: `This workspace allows up to ${APPROVAL_MODE_TEXT[state.highest].label}`}
									</span>
								) : null}
							</span>
						</SelectItem>
					);
				})}
			</SelectContent>
		</Select>
	);
}
