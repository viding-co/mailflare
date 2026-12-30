"use client";

import { useState } from "react";
import { useLanguage } from "@/components/language-provider";
import { Checkbox, Input } from "@/design-system";
import type { Account } from "../accounts/types";

export function RecipientPicker({ accounts, selected, onChange }: { accounts: Account[]; selected: Set<string>; onChange: (selected: Set<string>) => void }) {
	const { t } = useLanguage();
	const [search, setSearch] = useState("");
	const query = search.trim().toLowerCase();
	const matches = accounts.filter((account) => `${account.name} ${account.email}`.toLowerCase().includes(query));

	function toggle(id: string, checked: boolean) {
		const next = new Set(selected);
		if (checked) next.add(id);
		else next.delete(id);
		onChange(next);
	}

	return (
		<div className="space-y-2">
			<Input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder={t("announcements.searchPeople")} aria-label={t("announcements.searchPeople")} onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }} />
			<div role="group" aria-label={t("announcements.recipients")} className="max-h-48 overflow-y-auto rounded-lg border border-line p-1">
				{matches.map((account) => (
					<label key={account.id} className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-surface-muted">
						<Checkbox checked={selected.has(account.id)} onChange={(event) => toggle(account.id, event.target.checked)} />
						<span className="min-w-0 text-sm">
							<span className="block truncate text-fg">{account.name}</span>
							<span className="block truncate text-fg-muted">{account.email}</span>
						</span>
					</label>
				))}
				{matches.length === 0 && <p className="px-2 py-1.5 text-sm text-fg-muted">{t("announcements.noPeople")}</p>}
			</div>
			<p className="text-sm text-fg-muted">{t("common.selectedCount", { count: selected.size })}</p>
		</div>
	);
}
