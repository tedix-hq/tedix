import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { Button, buttonVariants } from "./button";

function renderControl(element: ReactElement) {
	const template = document.createElement("template");
	template.innerHTML = renderToStaticMarkup(element);
	return template.content.firstElementChild as HTMLElement;
}

it("keeps compact icon styling on the native button", () => {
	const button = renderControl(
		<Button aria-label="Close" size="icon-xs" variant="ghost">
			<svg aria-hidden="true" />
		</Button>,
	);

	expect(button.classList.contains("!size-6")).toBe(true);
	expect(button.classList.contains("!rounded-full")).toBe(true);
	expect(button.getAttribute("aria-label")).toBe("Close");
});

it("lets multiline text buttons grow while retaining primary emphasis", () => {
	const button = renderControl(
		<Button multiline size="xs">
			Name
			<br />
			Subtitle
		</Button>,
	);

	expect(button.classList.contains("h-auto")).toBe(true);
	expect(button.classList.contains("!h-6")).toBe(false);
	expect(button.style.getPropertyValue("--kumo-button-emphasis-bg")).toBe(
		"var(--tedix-action-primary)",
	);
});

it("shares buttonVariants with rendered links and respects caller alignment", () => {
	const props = {
		variant: "link",
		size: "sm",
		className: "justify-start",
	} as const;
	const link = renderControl(
		<Button {...props} render={<a href="/files" />}>
			Files
		</Button>,
	);
	const classes = buttonVariants(props).split(/\s+/);

	expect(link.getAttribute("href")).toBe("/files");
	expect(Array.from(link.classList)).toEqual(expect.arrayContaining(classes));
	expect(classes).toContain("text-kumo-link");
	expect(classes).toContain("justify-start");
	expect(classes).not.toContain("justify-center");
});
