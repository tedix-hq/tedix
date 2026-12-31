import { germanCopy } from "@/shared/os-copy-de";
import { Moon, Sun } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";
import { WithTooltip } from "@/components/kumo/tooltip";
import {
	type OsThemeMode,
	useGuestTheme,
	useWorkspaceGadgetTheme,
} from "@/lib/theme";

export interface AppThemeLabels {
	light: string;
	dark: string;
	switchToLight: string;
	switchToDark: string;
}

const DEFAULT_LABELS: AppThemeLabels = {
	get light() {
		return germanCopy("Light", "Hell");
	},
	get dark() {
		return germanCopy("Dark", "Dunkel");
	},
	get switchToLight() {
		return germanCopy("Switch to light mode", "Zur hellen Ansicht wechseln");
	},
	get switchToDark() {
		return germanCopy("Switch to dark mode", "Zur dunklen Ansicht wechseln");
	},
};

/**
 * Light/dark mode toggle for workspaces and shared pages. Mirrors
 * `AppTranslateButton`: names the appearance a click switches to, collapsing
 * to an icon on phone widths when `compact` is set.
 */
export function AppThemeButton({
	mode,
	onToggle,
	compact = false,
	iconOnly = false,
	labels = DEFAULT_LABELS,
}: {
	mode: OsThemeMode;
	onToggle: () => void;
	/** Icon only below the small breakpoint. */
	compact?: boolean;
	/** Icon only at every width, with a tooltip. */
	iconOnly?: boolean;
	labels?: AppThemeLabels;
}) {
	const isDark = mode === "dark";
	const text = isDark ? labels.light : labels.dark;
	const actionLabel = isDark ? labels.switchToLight : labels.switchToDark;
	const icon = isDark ? (
		<Sun size={16} aria-hidden />
	) : (
		<Moon size={16} aria-hidden />
	);

	if (iconOnly) {
		return (
			<WithTooltip label={actionLabel}>
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label={actionLabel}
					translate="no"
					data-app-theme={mode}
					onClick={onToggle}
				>
					{icon}
				</Button>
			</WithTooltip>
		);
	}

	return (
		<Button
			variant="ghost"
			size="sm"
			aria-label={actionLabel}
			title={actionLabel}
			translate="no"
			data-app-theme={mode}
			onClick={onToggle}
		>
			{icon}
			<span className={compact ? "sr-only sm:not-sr-only" : undefined}>
				{text}
			</span>
		</Button>
	);
}

/**
 * Signed-in workspace gadget light/dark toggle. Mirrors `AppTranslateButton`:
 * switches only the workspace's gadgets between light and dark while leaving
 * the Tedix OS shell appearance untouched.
 */
export function WorkspaceThemeButton({ workspaceId }: { workspaceId: string }) {
	const { mode, toggle } = useWorkspaceGadgetTheme(workspaceId);
	return <AppThemeButton mode={mode} onToggle={toggle} iconOnly />;
}

/** Visitor/shared-page light/dark toggle backed by the tab's guest theme. */
export function GuestThemeButton({
	compact = false,
	labels,
}: {
	compact?: boolean;
	labels?: AppThemeLabels;
}) {
	const { mode, toggle } = useGuestTheme();
	return (
		<AppThemeButton
			mode={mode}
			onToggle={toggle}
			compact={compact}
			labels={labels}
		/>
	);
}
