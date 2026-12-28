import { DetailLayout } from "@/components/kumo/page-shell";
import { skillBack } from "@/components/skill-detail-params";

export function SkillDetailPending() {
	return <DetailLayout back={skillBack} isPending />;
}
