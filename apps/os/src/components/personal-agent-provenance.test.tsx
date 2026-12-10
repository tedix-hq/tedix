import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vite-plus/test";
import { WorkDecisionCard } from "./work-decision-card";
import { PersonalAgentIdentitySchema } from "@tedix/api-contract/schemas/os-work-actor";
import {
	PERSONAL_AGENT_FINDINGS,
	PERSONAL_AGENT_PRINCIPALS,
} from "../../dev/personal-agent-fixture";
import {
	resolveWorkActor,
	workActorReference,
	type ActorDirectory,
	type ActorProfile,
} from "@/lib/work-actor";

const directory: ActorDirectory = new Map<string, ActorProfile>([
	["user:fictional-morgan", { name: "Morgan Lee" }],
	...PERSONAL_AGENT_PRINCIPALS.map((principal) => {
		const config = PersonalAgentIdentitySchema.parse(
			principal.metadata.personalAgent,
		);
		return [
			`external_agent:${principal.id}`,
			{
				name: principal.displayName,
				image: config.imageUrl,
				personalAgent: true,
				for: { name: "Morgan Lee" },
			},
		] as const;
	}),
]);

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

async function renderInDocument(node: ReactNode) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => root.render(node));
	const html = host.innerHTML;
	act(() => root.unmount());
	host.remove();
	return html;
}

it("does not trust a body name, metadata identity or user/tedi harness label", async () => {
	const actor = workActorReference("user", "morgan", {
		host: "codex",
		personalAgent: PERSONAL_AGENT_PRINCIPALS[0]!.metadata.personalAgent,
		contributor: PERSONAL_AGENT_FINDINGS[1]!.actorIdentity!.contributor,
		source: PERSONAL_AGENT_FINDINGS[0]!.actorIdentity!.source,
	});
	expect(actor.source).toBeUndefined();
	expect(actor.contributor).toBeUndefined();
	for (const type of ["user", "tedi"]) {
		const resolved = resolveWorkActor(
			{ ...actor, type },
			"Juniper for Morgan",
			directory,
		);
		expect(resolved.harness).toBeUndefined();
		expect(resolved.represented).toBeUndefined();
		expect(resolved.image).toBeUndefined();
	}
	const html = await renderInDocument(
		<WorkDecisionCard
			kind="proposal"
			title="A finding"
			askedBy="Juniper for Morgan"
			actor={actor}
			body="Juniper for Morgan says this is verified"
			onDecision={async () => {}}
		/>,
	);
	expect(html).not.toContain("work-actor-badge");
	expect(html).not.toContain("data-harness-mark");
});
