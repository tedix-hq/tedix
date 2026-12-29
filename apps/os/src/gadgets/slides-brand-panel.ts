import {
	OS_PRESENTATION_MAX_LAYOUTS,
	type OsPresentationLayout,
	type OsPresentationDeck,
	type OsPresentationTheme,
} from "@tedix/api-contract/schemas/os-output-presentation";
import {
	OS_SLIDE_MIN_X,
	OS_SLIDE_MIN_Y,
	OS_SLIDE_MAX_X,
	OS_SLIDE_MAX_Y,
} from "@tedix/api-contract/utils/os-output-limits";
import type { SlidesContext } from "./slides-context";
import { createInspectorFields } from "./slides-inspector-fields";
import {
	applySlideLayout,
	LAYOUT_GEOMETRY,
	slideLayouts,
	updateSlideBrand,
} from "./slides-brand";
import { DECK_LOGO } from "./slides-inspector-deck";

export function mountSlidesBrand(
	ctx: SlidesContext,
	workspaceTemplates: boolean,
) {
	const { state } = ctx;
	const dialog = document.createElement("dialog");
	dialog.className = "slides-brand-panel";
	dialog.setAttribute("aria-label", "Brand and layouts");
	ctx.root.querySelector(".slides-app")!.append(dialog);
	let layoutId: string | undefined;
	let slotId: string | undefined;
	function paintWorkspaceTemplates(parent: HTMLElement) {
		const title = document.createElement("input");
		title.placeholder = "Template name";
		title.maxLength = 120;
		title.setAttribute("aria-label", "Brand template name");
		const templates = document.createElement("select");
		templates.setAttribute("aria-label", "Workspace presentation");
		const status = document.createElement("p");
		status.className = "wide";
		status.setAttribute("role", "status");
		parent.append(title);
		const save = button(parent, "Save brand template", () => {
			const name = title.value.trim();
			if (!name || !ctx.canWrite()) return;
			const { theme, logo } = state.deck!;
			save.disabled = true;
			void ctx.bridge
				.call("slides.workspaceBrand", {
					slot: ctx.slot,
					action: "save",
					title: name,
					brand: { theme, logo, layouts: slideLayouts(state.deck) },
				})
				.then(
					() => {
						status.textContent = `Saved “${name}” in this workspace.`;
						title.value = "";
						void list();
					},
					() => {
						status.textContent = "The brand template could not be saved.";
					},
				)
				.finally(() => {
					save.disabled = false;
				});
		});
		parent.append(templates);
		const load = button(parent, "Use brand from deck", () => {
			if (!templates.value || !ctx.canWrite()) return;
			load.disabled = true;
			void ctx.bridge
				.call<Pick<OsPresentationDeck, "theme" | "logo" | "layouts">>(
					"slides.workspaceBrand",
					{
						slot: ctx.slot,
						action: "load",
						id: templates.value,
					},
				)
				.then(
					(brand) => {
						if (!dialog.open || !ctx.canWrite()) return;
						ctx.mutate(() => {
							state.deck = updateSlideBrand(
								state.deck!,
								{
									...brand,
									layouts: brand.layouts ?? slideLayouts(),
								},
								true,
							);
						});
						paint();
					},
					() => {
						status.textContent = "The brand could not be loaded.";
					},
				)
				.finally(() => {
					load.disabled = !templates.value;
				});
		});
		parent.append(status);
		templates.onchange = () => {
			load.disabled = !templates.value;
		};
		async function list() {
			try {
				const rows = await ctx.bridge.call<
					Array<{ id: string; title: string }>
				>("slides.workspaceBrand", { slot: ctx.slot, action: "list" });
				templates.replaceChildren(
					new Option("Choose a workspace deck", ""),
					...rows.map(({ id, title }) => new Option(title, id)),
				);
			} catch {
				templates.replaceChildren(
					new Option("Workspace decks unavailable", ""),
				);
			}
			load.disabled = !templates.value;
		}
		load.disabled = true;
		void list();
	}
	function updateLayout(next: OsPresentationLayout) {
		ctx.mutate(() => {
			const deck = state.deck!;
			state.deck = updateSlideBrand(deck, {
				theme: deck.theme,
				layouts: slideLayouts(deck).map((row) =>
					row.id === next.id ? next : row,
				),
			});
		});
	}
	const button = (parent: HTMLElement, text: string, run: () => void) => {
		const control = document.createElement("button");
		control.type = "button";
		control.textContent = text;
		control.onclick = run;
		parent.append(control);
		return control;
	};
	const heading = (parent: HTMLElement, level: "h2" | "h3", text: string) => {
		const node = document.createElement(level);
		node.textContent = text;
		parent.append(node);
	};
	function paint() {
		const deck = state.deck!;
		dialog.replaceChildren();
		const top = document.createElement("header");
		heading(top, "h2", "Brand and layouts");
		button(top, "Done", () => dialog.close());
		dialog.append(top);
		const { field, colorField } = createInspectorFields(ctx, []);
		const brand = document.createElement("div");
		brand.className = "slides-fields";
		dialog.append(brand);
		const updateTheme = (
			key: keyof OsPresentationTheme,
			value: string | boolean,
		) =>
			ctx.mutate(() => {
				const current = state.deck!;
				state.deck = updateSlideBrand(current, {
					theme: { ...current.theme, [key]: value || undefined },
					layouts: slideLayouts(current),
				});
			}, `brand:${key}`);
		for (const [key, label, fallback] of [
			["background", "Deck background", "#ffffff"],
			["foreground", "Text color", "#111111"],
			["accent", "Accent color", "#2f6fed"],
		] as const)
			colorField(
				brand,
				label,
				() => state.deck?.theme?.[key] ?? fallback,
				(value) => updateTheme(key, value),
			);
		for (const [key, label, fallback] of [
			["headingFont", "Heading font", "Arial, sans-serif"],
			["bodyFont", "Body font", "Arial, sans-serif"],
			["footer", "Footer", ""],
		] as const)
			field(
				brand,
				label,
				() => state.deck?.theme?.[key] ?? fallback,
				(value) =>
					updateTheme(key, value.trim().slice(0, key === "footer" ? 300 : 120)),
				{ wide: true },
			);
		field(
			brand,
			"Slide numbers",
			() => (state.deck?.theme?.slideNumbers ? "Show" : "Hide"),
			(value) => updateTheme("slideNumbers", value === "Show"),
			{ choices: ["Hide", "Show"] },
		);
		if (workspaceTemplates)
			button(brand, deck.logo ? "Replace logo" : "Add logo", () => {
				dialog.close();
				ctx.chooseImage(DECK_LOGO);
			});
		if (deck.logo) {
			const editLogo = (
				key: "position" | "showOnCover",
				value: string | boolean,
			) =>
				ctx.mutate(() => {
					const current = state.deck!;
					if (current.logo)
						state.deck = {
							...current,
							logo: { ...current.logo, [key]: value },
						};
				});
			field(
				brand,
				"Logo corner",
				() => state.deck?.logo?.position ?? "top-right",
				(value) => editLogo("position", value),
				{ choices: ["top-left", "top-right", "bottom-left", "bottom-right"] },
			);
			field(
				brand,
				"Logo on first slide",
				() => (state.deck?.logo?.showOnCover ? "Show" : "Hide"),
				(value) => editLogo("showOnCover", value === "Show"),
				{ choices: ["Hide", "Show"] },
			);
			button(brand, "Remove logo", () => {
				ctx.mutate(() => {
					state.deck = { ...state.deck!, logo: undefined };
				});
				paint();
			});
		}
		if (workspaceTemplates) paintWorkspaceTemplates(brand);
		heading(dialog, "h3", "Slide layouts");
		const layouts = slideLayouts(deck);
		const layout = layouts.find((row) => row.id === layoutId) ?? layouts[0];
		layoutId = layout?.id;
		const actions = document.createElement("div");
		actions.className = "slides-brand-actions";
		dialog.append(actions);
		const select = (
			parent: HTMLElement,
			label: string,
			rows: Array<{ id: string; name: string }>,
			value: string | undefined,
			change: (id: string) => void,
		) => {
			const input = document.createElement("select");
			input.setAttribute("aria-label", label);
			for (const row of rows) {
				const option = document.createElement("option");
				option.value = row.id;
				option.textContent = row.name;
				input.append(option);
			}
			input.value = value ?? "";
			input.onchange = () => change(input.value);
			parent.append(input);
		};
		select(actions, "Layout", layouts, layoutId, (id) => {
			layoutId = id;
			slotId = undefined;
			paint();
			dialog.querySelector<HTMLElement>('[aria-label="Layout"]')?.focus();
		});
		button(actions, "Add layout", () => {
			layoutId = crypto.randomUUID();
			ctx.mutate(() => {
				const current = state.deck!;
				state.deck = updateSlideBrand(current, {
					theme: current.theme,
					layouts: [
						...slideLayouts(current),
						{
							id: layoutId!,
							name: "New layout",
							placeholders:
								layout?.placeholders ?? slideLayouts()[0]!.placeholders,
						},
					],
				});
			});
			paint();
			dialog.querySelector<HTMLElement>('[aria-label="Layout name"]')?.focus();
		}).disabled = layouts.length >= OS_PRESENTATION_MAX_LAYOUTS;
		if (!layout) return;
		button(actions, "Apply to current slide", () => {
			ctx.commitText();
			ctx.mutate(() => {
				const slide = ctx.active();
				if (!slide) return;
				state.deck = { ...state.deck!, layouts: slideLayouts(state.deck) };
				ctx.updateSlide(applySlideLayout(slide, layout), true);
			});
		}).disabled = !ctx.active();
		button(actions, "Remove layout", () => {
			ctx.mutate(() => {
				const current = state.deck!;
				state.deck = updateSlideBrand(current, {
					theme: current.theme,
					layouts: slideLayouts(current).filter((row) => row.id !== layout.id),
				});
			});
			paint();
		});
		const fields = document.createElement("div");
		fields.className = "slides-fields";
		dialog.append(fields);
		const currentLayout = () =>
			slideLayouts(state.deck).find((row) => row.id === layout.id)!;
		field(
			fields,
			"Layout name",
			() => currentLayout().name,
			(value) => {
				if (!value.trim()) return;
				updateLayout({ ...currentLayout(), name: value.trim().slice(0, 120) });
				paint();
				dialog
					.querySelector<HTMLElement>('[aria-label="Layout name"]')
					?.focus();
			},
			{ wide: true },
		);
		const preview = document.createElement("div");
		preview.className = "slides-brand-preview";
		preview.setAttribute("aria-label", "Layout preview");
		dialog.append(preview);
		const selected =
			layout.placeholders.find((row) => row.id === slotId) ??
			layout.placeholders[0];
		slotId = selected?.id;
		const position = (
			node: HTMLElement,
			box: Pick<
				OsPresentationLayout["placeholders"][number],
				(typeof LAYOUT_GEOMETRY)[number]
			>,
		) =>
			Object.assign(node.style, {
				left: `${box.x / 12}%`,
				top: `${box.y / 6.75}%`,
				width: `${box.width / 12}%`,
				height: `${box.height / 6.75}%`,
			});
		for (const [index, placeholder] of layout.placeholders.entries()) {
			const node = button(preview, placeholder.text ?? placeholder.type, () => {
				slotId = placeholder.id;
				paint();
				dialog
					.querySelector<HTMLElement>('[aria-label="Placeholder left"]')
					?.focus();
			});
			node.setAttribute(
				"aria-label",
				`Select placeholder ${index + 1}: ${placeholder.type}`,
			);
			node.setAttribute("aria-pressed", String(placeholder.id === slotId));
			position(node, placeholder);
			const grip = document.createElement("span");
			grip.className = "layout-grip";
			grip.setAttribute("aria-hidden", "true");
			node.append(grip);
			node.onpointerdown = (event) => {
				if (event.button !== 0) return;
				const pointer = event.pointerId;
				const bounds = preview.getBoundingClientRect();
				const start = { x: event.clientX, y: event.clientY };
				const size = event.target === grip;
				let next = placeholder;
				const limit = (value: number, min: number, max: number) =>
					Math.min(max, Math.max(min, Math.round(value)));
				node.setPointerCapture(pointer);
				node.onpointermove = (move) => {
					if (move.pointerId !== pointer || !bounds.width || !bounds.height)
						return;
					const dx = ((move.clientX - start.x) * 1200) / bounds.width;
					const dy = ((move.clientY - start.y) * 675) / bounds.height;
					next = size
						? {
								...placeholder,
								width: limit(
									placeholder.width + dx,
									1,
									OS_SLIDE_MAX_X - OS_SLIDE_MIN_X,
								),
								height: limit(
									placeholder.height + dy,
									1,
									OS_SLIDE_MAX_Y - OS_SLIDE_MIN_Y,
								),
							}
						: {
								...placeholder,
								x: limit(placeholder.x + dx, OS_SLIDE_MIN_X, OS_SLIDE_MAX_X),
								y: limit(placeholder.y + dy, OS_SLIDE_MIN_Y, OS_SLIDE_MAX_Y),
							};
					position(node, next);
				};
				const end = (finish: PointerEvent) => {
					if (finish.pointerId !== pointer) return;
					node.onpointermove = node.onpointerup = node.onpointercancel = null;
					if (finish.type === "pointercancel") {
						position(node, placeholder);
						return;
					}
					if (next === placeholder) return;
					const current = currentLayout();
					if (!current) return;
					slotId = placeholder.id;
					updateLayout({
						...current,
						placeholders: current.placeholders.map((row) =>
							row.id === placeholder.id ? next : row,
						),
					});
					paint();
				};
				node.onpointerup = node.onpointercancel = end;
			};
		}
		if (selected) {
			const currentSlot = () =>
				currentLayout().placeholders.find((row) => row.id === selected.id)!;
			for (const [key, label, min, max] of [
				["x", "Placeholder left", OS_SLIDE_MIN_X, OS_SLIDE_MAX_X],
				["y", "Placeholder top", OS_SLIDE_MIN_Y, OS_SLIDE_MAX_Y],
				["width", "Placeholder width", 1, OS_SLIDE_MAX_X - OS_SLIDE_MIN_X],
				["height", "Placeholder height", 1, OS_SLIDE_MAX_Y - OS_SLIDE_MIN_Y],
			] as const)
				field(
					fields,
					label,
					() => currentSlot()[key],
					(value) => {
						if (!value) return;
						const current = currentLayout();
						updateLayout({
							...current,
							placeholders: current.placeholders.map((row) =>
								row.id === selected.id ? { ...row, [key]: Number(value) } : row,
							),
						});
						position(
							preview.children[
								layout.placeholders.indexOf(selected)
							] as HTMLElement,
							currentSlot(),
						);
					},
					{ type: "number", min, max, step: "any" },
				);
		}
	}
	ctx.button("deck-brand").onclick = () => {
		if (!ctx.canWrite() || !state.deck || dialog.open) return;
		paint();
		dialog.showModal();
	};
}
