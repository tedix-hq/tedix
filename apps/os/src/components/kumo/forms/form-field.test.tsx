import { useForm } from "@tanstack/react-form";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vite-plus/test";
import { FormField } from "./form-field";

function renderField(errors: unknown[]) {
	function TestForm() {
		const form = useForm({ defaultValues: { name: "" } });
		form.setFieldMeta("name", (meta) => ({
			...meta,
			isTouched: true,
			errorMap: { onChange: errors },
		}));

		return (
			<FormField form={form} name="name">
				{() => null}
			</FormField>
		);
	}

	const container = document.createElement("div");
	container.innerHTML = renderToStaticMarkup(<TestForm />);
	return container.querySelector("[id$='-error']")?.textContent;
}

test("shows readable text for an unrecognised validation error", () => {
	expect(renderField([{ code: "x" }])).toBe("Check this field");
});

test("prefers the first usable validation message", () => {
	expect(
		renderField([{ code: "x" }, { message: "Enter a name" }, "Too short"]),
	).toBe("Enter a name");
	expect(renderField(["Too short"])).toBe("Too short");
});
