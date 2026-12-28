import type { RecentAddress } from "./browser-recents";

// Runs only in the trusted toolbar document. Titles and addresses are page data.
export function renderBrowserStart(
	recent: RecentAddress[],
	bookmarks: RecentAddress[],
	icons: { edit: string; close: string },
	controls: string,
	limit: number,
) {
	const options = document.querySelector("#recent")!;
	options.replaceChildren(
		...recent.map(({ url, title }) => new Option(title, url)),
	);
	function render(id: string, entries: RecentAddress[], saved: boolean) {
		const list = document.querySelector<HTMLUListElement>(id)!;
		list.replaceChildren();
		list.hidden = !entries.length;
		const heading = document.createElement("h2");
		heading.textContent = saved ? "Bookmarks" : "Recent addresses";
		list.append(heading);
		for (const { url, title } of entries) {
			const item = document.createElement("li");
			const shown = url.replace(/^https:\/\//, "").replace(/\/$/, "");
			const link = document.createElement("a");
			link.href = controls + "/open?url=" + encodeURIComponent(url);
			link.className = "address-link";
			link.title = url;
			const name = document.createElement("b");
			name.textContent = title || shown;
			link.append(name);
			if (title) {
				const address = document.createElement("small");
				address.textContent = shown;
				link.append(address);
			}
			item.append(link);
			if (saved) {
				const edit = document.createElement("button");
				edit.className = "icon";
				edit.title = "Edit bookmark";
				edit.ariaLabel = "Edit " + (title || shown);
				edit.innerHTML = icons.edit;
				edit.onclick = () => {
					const form = document.createElement("form");
					form.action = controls + "/edit-bookmark";
					const field = (
						key: string,
						label: string,
						value: string,
						maxLength: number,
					) => {
						const input = document.createElement("input");
						input.name = key;
						input.ariaLabel = input.placeholder = label;
						input.value = value;
						input.maxLength = maxLength;
						form.append(input);
						return input;
					};
					field("previous", "", url, 2048).type = "hidden";
					const label = field("title", "Name", title, 160);
					field("url", "Address", url, 2048).required = true;
					const buttons = document.createElement("div");
					const cancel = document.createElement("button");
					cancel.type = "button";
					cancel.textContent = "Cancel";
					const save = document.createElement("button");
					save.type = "submit";
					save.textContent = "Save";
					buttons.append(cancel, save);
					form.append(buttons);
					const restore = () => {
						item.replaceChildren(link, edit, remove);
						edit.focus();
					};
					cancel.onclick = restore;
					form.onkeydown = (e) => {
						if (e.key === "Escape") restore();
					};
					item.replaceChildren(form);
					label.select();
				};
				item.append(edit);
			}
			const remove = document.createElement("a");
			remove.className = "icon";
			remove.href =
				controls +
				(saved ? "/remove-bookmark" : "/forget") +
				"?url=" +
				encodeURIComponent(url);
			remove.title = saved ? "Remove bookmark" : "Remove from recent addresses";
			remove.ariaLabel = "Remove " + shown;
			remove.innerHTML = icons.close;
			item.append(remove);
			list.append(item);
		}
	}
	render("#bookmarks", bookmarks, true);
	render("#recents", recent.slice(0, limit), false);
}
