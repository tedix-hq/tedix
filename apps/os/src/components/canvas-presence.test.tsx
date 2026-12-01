import { cloneElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import type { CollabParticipant } from "@/collab/presence";

/*
 * Server rendering starts the real popover closed, hiding the roster markup.
 * Mock its composable parts so assertions exercise the popup content and the
 * positioner's layer.
 */
vi.mock("@cloudflare/kumo/components/popover", () => {
	type PartProps = { children?: ReactNode; className?: string };
	type TriggerProps = PartProps & { render?: ReactElement };

	function Part({ children, className }: PartProps) {
		return <div className={className}>{children}</div>;
	}

	function Root({ children }: PartProps) {
		return <div>{children}</div>;
	}

	function Trigger({ children, render }: TriggerProps) {
		return render ?? <>{children}</>;
	}

	// Base UI merges the component's children into the rendered element.
	function Close({ children, render }: TriggerProps) {
		return render ? cloneElement(render, undefined, children) : children;
	}

	function Positioner({ children, className }: PartProps) {
		return (
			<div data-part="positioner" className={className}>
				{children}
			</div>
		);
	}
	function Popup({ children, className }: PartProps) {
		return <section className={className}>{children}</section>;
	}

	function Title({ children, className }: PartProps) {
		return <h2 className={className}>{children}</h2>;
	}

	const Popover = Object.assign(Root, {
		Trigger,
		Portal: Part,
		Positioner,
		Popup,
		Arrow: Part,
		Title,
		Description: Part,
		Close,
	});

	return {
		Popover,
		PopoverDescription: Part,
		PopoverRoot: Root,
		PopoverTitle: Title,
		PopoverTrigger: Trigger,
	};
});

import {
	CanvasPresence,
	FilePresenceAvatars,
	presenceArtifactDoc,
	presenceByDocKey,
} from "./canvas-presence";

function participant(
	key: string,
	displayName: string,
	kind: CollabParticipant["kind"] = "human",
): CollabParticipant {
	return {
		key,
		displayName,
		kind,
		role: kind === "human" ? "member" : "operator",
		verified: true,
		clientIds: [1],
		location: { surface: "canvas", artifactLabel: "Launch deck" },
		selection: null,
		sessions: 1,
	};
}

describe("CanvasPresence", () => {
	it("renders an accessible compact Kumo roster without raw IDs", () => {
		const html = renderToStaticMarkup(
			<CanvasPresence
				participants={[
					participant("opaque-a", "Ada Lovelace"),
					participant("opaque-b", "CTO", "tedi"),
					participant("opaque-c", "Codex", "external_agent"),
					participant("opaque-d", "Grace Hopper"),
					{ ...participant("opaque-self", "My name"), isSelf: true },
				]}
			/>,
		);
		expect(html).toContain("4 collaborators here now");
		expect(html).toContain("+2");
		expect(html).toContain("You (another tab)");
		expect(html).toContain("External agent");
		expect(html).not.toContain("opaque-a");
	});

	it("paints initials with the shared entity palette, not a hand-picked hue", () => {
		const html = renderToStaticMarkup(
			<CanvasPresence
				participants={[
					participant("opaque-a", "Ada Lovelace"),
					participant("opaque-b", "Grace Hopper"),
				]}
			/>,
		);
		// Trigger stack and roster row each render one avatar per person.
		expect(html.match(/data-avatar-palette="\d"/g)).toHaveLength(4);
		expect(html).toContain('data-entity-kind="person"');
		expect(html).not.toMatch(/background-color:\s*#/);
		expect(html).not.toContain("canvas-presence-avatar");
	});

	it("says in one line where each person is, marking the open item", () => {
		const inApp = {
			...participant("opaque-a", "Ada King"),
			location: {
				surface: "canvas" as const,
				artifactKind: "gadget" as const,
				artifactLabel: "Reddit Opportunities",
			},
		};
		const elsewhere = participant("opaque-b", "Ada Lovelace");
		const nowhere = { ...participant("opaque-c", "Teammate"), location: null };
		const html = renderToStaticMarkup(
			<CanvasPresence
				participants={[inApp, elsewhere, nowhere]}
				openItem={{ kind: "gadget", label: "Reddit Opportunities" }}
			/>,
		);
		expect(html).toContain("In this app");
		expect(html).toContain("Viewing Launch deck");
		expect(html).toContain("In this workspace");
		expect(html).not.toContain("Human ·");
		// The stack and the roster draw the same initials.
		expect(html.match(/>AK</g)).toHaveLength(2);
	});

	it("opens the file a person is in from their roster row", () => {
		const inFile = {
			...participant("opaque-a", "Ada King"),
			location: {
				surface: "canvas" as const,
				artifactKind: "output" as const,
				artifactId: "output-1",
				artifactLabel: "Launch deck",
			},
		};
		const html = renderToStaticMarkup(
			<CanvasPresence
				participants={[inFile, participant("opaque-b", "Ada Lovelace")]}
				onOpenDoc={() => {}}
			/>,
		);
		// The person in a file gets a button that opens it; the one with a
		// label but no id stays inert text.
		expect(html).toContain('title="Open Launch deck"');
		expect(html.match(/<button[^>]*class="canvas-presence-open/g)).toHaveLength(
			1,
		);
	});

	it("maps a participant to the file their location names", () => {
		const inFile = {
			...participant("opaque-a", "Ada King"),
			location: {
				surface: "canvas" as const,
				artifactKind: "gadget" as const,
				artifactId: "gadget-1",
				artifactLabel: "Research",
			},
		};
		expect(presenceArtifactDoc(inFile)).toEqual({
			type: "gadget",
			id: "gadget-1",
		});
		// A kind or label without an id opens nothing.
		expect(presenceArtifactDoc(participant("opaque-b", "Ada Lovelace"))).toBe(
			null,
		);
		const byDoc = presenceByDocKey([inFile]);
		expect(byDoc.get("gadget:gadget-1")?.map((p) => p.key)).toEqual([
			"opaque-a",
		]);
	});

	it("renders the people inside one file as small avatars", () => {
		const html = renderToStaticMarkup(
			<FilePresenceAvatars
				participants={[
					participant("opaque-a", "Ada King"),
					participant("opaque-b", "Grace Hopper"),
					participant("opaque-c", "Edsger Dijkstra"),
					participant("opaque-d", "Barbara Liskov"),
				]}
			/>,
		);
		expect(html).toContain('title="Ada King is in this file"');
		expect(html).toContain("+1");
		expect(
			renderToStaticMarkup(<FilePresenceAvatars participants={[]} />),
		).toBe("");
	});

	it("renders nothing when nobody else is present", () => {
		expect(renderToStaticMarkup(<CanvasPresence participants={[]} />)).toBe("");
	});

	it("uses the adapter dropdown layer on the roster positioner", () => {
		const html = renderToStaticMarkup(
			<CanvasPresence
				participants={[participant("opaque-a", "Ada Lovelace")]}
			/>,
		);

		// Prove the popup is present before asserting anything about it. Without
		// this guard the drift assertions below hold trivially whenever the popup
		// stops rendering — which is exactly how this test silently stopped
		// covering the `!z-[1100]` it exists to catch.
		expect(html).toMatch(
			/<div data-part="positioner" class="isolate z-\(--tedix-layer-dropdown\)"><section class="[^"]*!w-\[280px\]/,
		);
		expect(html).toContain("shadow-tedix-floating");
		expect(html).toContain("1 collaborator here now");

		// Kumo's `Popover.Content` lands `className` on the popup, inside Base UI's
		// transformed positioner — a z-index there is trapped in that stacking
		// context. The adapter must put the dropdown layer on the positioner; the
		// compound upstream Content bypasses it and lets the toolbar cover it.
		expect(html).not.toMatch(/z-\[/);
		expect(html).not.toContain("z-index");
		expect(html).not.toMatch(/\bz-\d/);
		expect(html).toContain(
			'data-part="positioner" class="isolate z-(--tedix-layer-dropdown)"',
		);
	});
});
