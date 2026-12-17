import { Link } from "@tanstack/react-router";
import { KumoTabs } from "@/components/kumo/tabs";

const SKILL_TABS = [
	{ value: "overview", label: "Overview" },
	{ value: "runs", label: "Runs" },
	{ value: "versions", label: "Versions" },
	{ value: "settings", label: "Settings" },
	{ value: "source", label: "Files" },
] as const;

export function activeSkillTab(pathname: string) {
	return (
		SKILL_TABS.find((tab) => pathname.endsWith(`/${tab.value}`))?.value ??
		"overview"
	);
}

export function SkillDetailTabs({
	skillId,
	activeTab,
}: {
	skillId: string;
	activeTab: string;
}) {
	return (
		<KumoTabs
			aria-label="Skill sections"
			variant="underline"
			value={activeTab}
			tabs={SKILL_TABS.map((tab) => ({
				value: tab.value,
				label: tab.label,
				nativeButton: false,
				render: (
					<Link
						to={
							tab.value === "overview"
								? "/skills/$skillId"
								: `/skills/$skillId/${tab.value}`
						}
						params={{ skillId }}
					/>
				),
			}))}
		/>
	);
}
