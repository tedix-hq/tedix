import { Info, Warning, WarningCircle } from "@phosphor-icons/react";
import { Banner } from "@/components/kumo/banner";
import { Link } from "@/components/kumo/link";
import type { RunnerProblemGroup } from "@/lib/runner-skip-reasons";

export function ProblemBanner({ problem }: { problem: RunnerProblemGroup }) {
	const icon =
		problem.variant === "error" ? (
			<WarningCircle aria-hidden size={18} weight="fill" />
		) : problem.variant === "alert" ? (
			<Warning aria-hidden size={18} weight="fill" />
		) : (
			<Info aria-hidden size={18} weight="fill" />
		);
	return (
		<Banner
			data-runner-problem={problem.id}
			variant={problem.variant}
			icon={icon}
			title={problem.title}
			description={problem.description}
			action={
				<Link href={problem.actionHref} className="shrink-0 font-medium">
					{problem.actionLabel}
				</Link>
			}
		/>
	);
}
