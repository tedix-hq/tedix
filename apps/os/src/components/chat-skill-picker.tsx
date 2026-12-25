import { X } from "@phosphor-icons/react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";

/** The selected skills, as removable composer pills. */
export function ChatSkillPills({
	onRemove,
	skills,
}: {
	onRemove: (slug: string) => void;
	skills: ReadonlyArray<{ slug: string; title: string }>;
}) {
	if (skills.length === 0) return null;
	return (
		<div data-slot="skill-pills" className="flex flex-wrap gap-2 px-3 pt-3">
			{skills.map((skill) => (
				<Badge
					key={skill.slug}
					variant="outline"
					className="max-w-full gap-1 pr-1"
				>
					<span className="min-w-0 truncate">{skill.title}</span>
					<Button
						type="button"
						size="icon-sm"
						variant="ghost"
						aria-label={`Remove ${skill.title}`}
						onClick={() => onRemove(skill.slug)}
						icon={<X size={12} />}
					/>
				</Badge>
			))}
		</div>
	);
}
