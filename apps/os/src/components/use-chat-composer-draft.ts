import { useQuery } from "@tanstack/react-query";
import { parseSkillReferences } from "@tedix/api-contract/utils/skill-reference";
import {
	type FocusEvent,
	type KeyboardEvent,
	type RefObject,
	useCallback,
	useEffect,
	useId,
	useMemo,
	useState,
} from "react";
import {
	type ComposerSkill,
	composerReachableSkills,
	draftPickerTrigger,
	filterComposerSkills,
	insertSkillReference,
	removeSkillReference,
} from "@/lib/chat-skill-picker";
import { isImeComposing } from "@/lib/keyboard";
import { osQuery } from "@/lib/os-query-options";
import {
	SKILL_CATALOG_LIMIT,
	skillCatalogQueryOptions,
} from "@/lib/query-options/skills";

export function useChatComposerDraft({
	draft,
	updateDraft,
	composerRef,
}: {
	draft: string;
	updateDraft: (value: string) => void;
	composerRef: RefObject<HTMLTextAreaElement | null>;
}) {
	const [menuOpen, setMenuOpen] = useState(false);
	const [skillSearch, setSkillSearch] = useState<string | null>(null);
	const skillTrigger = skillSearch ?? draftPickerTrigger(draft);
	const skillListboxId = useId();
	const [skillPickerDismissed, setSkillPickerDismissed] = useState(false);
	const [skillActiveIndex, setSkillActiveIndex] = useState(-1);
	// Exclude archived and improvement copies before the server applies the limit.
	const skillCatalog = useQuery({
		...skillCatalogQueryOptions({
			limit: SKILL_CATALOG_LIMIT,
			excludeArchived: true,
			excludeImprovements: true,
		}),
		enabled: menuOpen || (skillTrigger !== null && !skillPickerDismissed),
		// Recheck on open so a cached failure or stale catalog does not hide skills.
		staleTime: 0,
		gcTime: 0,
		retry: false,
	});
	const composerTools = useQuery({
		...osQuery.apps.listComposerCommands.queryOptions({ input: {} }),
		enabled: menuOpen,
		staleTime: 0,
		gcTime: 0,
	});
	const reachableSkills = useMemo(
		() => composerReachableSkills(skillCatalog.data?.entries ?? []),
		[skillCatalog.data],
	);
	const skillMatches = useMemo(
		() =>
			skillTrigger === null
				? []
				: filterComposerSkills(reachableSkills, skillTrigger),
		[reachableSkills, skillTrigger],
	);
	const skillPickerOpen =
		skillTrigger !== null &&
		!skillPickerDismissed &&
		(skillSearch !== null ||
			skillCatalog.isPending ||
			skillCatalog.isError ||
			skillMatches.length > 0);
	const skillListboxOpen =
		skillSearch === null &&
		skillPickerOpen &&
		!skillCatalog.isPending &&
		!skillCatalog.isError;
	// Derive pills from the draft so they follow hand-edited references too.
	const referencedSlugs = useMemo(() => parseSkillReferences(draft), [draft]);
	const skillTitles = useMemo(() => {
		const titles = new Map<string, string>();
		for (const skill of reachableSkills) titles.set(skill.slug, skill.title);
		return titles;
	}, [reachableSkills]);
	const skillPills = useMemo(
		() =>
			referencedSlugs.map((slug) => ({
				slug,
				title: skillTitles.get(slug) ?? slug,
			})),
		[referencedSlugs, skillTitles],
	);
	const confirmSkill = useCallback(
		(skill: ComposerSkill) => {
			updateDraft(insertSkillReference(draft, skill.slug));
			setSkillSearch(null);
			setSkillActiveIndex(-1);
			composerRef.current?.focus();
		},
		[composerRef, draft, updateDraft],
	);
	const dismissSkillPicker = () => {
		setSkillPickerDismissed(true);
		setSkillSearch(null);
	};
	const handleSkillPickerKey = (event: KeyboardEvent) => {
		if (isImeComposing(event)) return false;
		if (skillPickerOpen && skillMatches.length > 0) {
			if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				setSkillActiveIndex((index) => {
					const step = event.key === "ArrowDown" ? 1 : -1;
					const next = index + step;
					if (next < 0) return skillMatches.length - 1;
					return next >= skillMatches.length ? 0 : next;
				});
				return true;
			}
			// Without an explicitly highlighted row, Enter still sends bare slash text.
			if (event.key === "Enter" && !event.shiftKey) {
				const highlighted = skillMatches[skillActiveIndex];
				if (highlighted) {
					event.preventDefault();
					confirmSkill(highlighted);
					return true;
				}
			}
		}
		if (skillPickerOpen && event.key === "Escape") {
			event.preventDefault();
			dismissSkillPicker();
			composerRef.current?.focus();
			return true;
		}
		if (skillSearch !== null && event.key === "Enter") {
			event.preventDefault();
			return true;
		}
		return false;
	};

	// A new trigger is a new list; an old highlight could select the wrong row.
	useEffect(() => {
		setSkillActiveIndex(-1);
		if (skillTrigger === null) setSkillPickerDismissed(false);
	}, [skillTrigger]);

	return {
		menuOpen,
		setMenuOpen,
		commands: composerTools.data?.commands ?? [],
		reachableSkills,
		openSkillSearch: () => {
			setSkillPickerDismissed(false);
			setSkillActiveIndex(-1);
			setSkillSearch("");
		},
		handleSkillPickerKey,
		handleDraftBlur: (event: FocusEvent<HTMLTextAreaElement>) => {
			if (
				skillSearch === null &&
				skillPickerOpen &&
				event.relatedTarget instanceof Element &&
				!event.relatedTarget.closest('[data-slot="skill-picker"]')
			) {
				setSkillPickerDismissed(true);
			}
		},
		skillListboxOpen,
		skillListboxId,
		skillActiveIndex,
		skillPickerProps: skillPickerOpen
			? {
					activeIndex: skillActiveIndex,
					anchorRef: composerRef,
					error: skillCatalog.isError,
					listboxId: skillListboxId,
					loading: skillCatalog.isPending,
					onDismiss: dismissSkillPicker,
					onRetry: () => void skillCatalog.refetch(),
					onSelect: confirmSkill,
					search:
						skillSearch === null
							? undefined
							: {
									value: skillSearch,
									onValueChange: setSkillSearch,
									onKeyDown: handleSkillPickerKey,
								},
					skills: skillMatches,
				}
			: null,
		skillPills,
		removeSkill: (slug: string) => {
			updateDraft(removeSkillReference(draft, slug));
			composerRef.current?.focus();
		},
	};
}
