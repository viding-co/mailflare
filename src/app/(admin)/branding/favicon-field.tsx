"use client";

import { useRef, useState } from "react";
import { useLanguage } from "@/components/language-provider";
import { Button, Field, Input } from "@/design-system";
import { BRANDING_FAVICON_ACCEPT, type FaviconChange } from "./utils";

/** The browser-tab icon, which follows the app icon until a separate one is chosen. */
export function FaviconField({ value, version, appIconUrl, onChange }: { value: FaviconChange; version: number; appIconUrl: string; onChange: (value: FaviconChange) => void }) {
	const { t } = useLanguage();
	const inputRef = useRef<HTMLInputElement>(null);
	const [picked, setPicked] = useState<string | null>(null);

	function choose(event: React.ChangeEvent<HTMLInputElement>) {
		const file = event.target.files?.[0];
		// Cleared so the same file can be chosen again.
		event.target.value = "";
		if (!file) return;
		if (picked) URL.revokeObjectURL(picked);
		setPicked(URL.createObjectURL(file));
		onChange(file);
	}

	return (
		<Field label={t("branding.favicon")} htmlFor="favicon" hint={t("branding.faviconHint")}>
			<Input id="favicon" ref={inputRef} type="file" accept={BRANDING_FAVICON_ACCEPT} className="hidden" onChange={choose} />
			<div className="flex items-center gap-3">
				<img src={value === "remove" ? appIconUrl : value && picked ? picked : `/api/branding/favicon?v=${version}`} alt={t("branding.favicon")} className="h-8 w-8 object-contain" />
				<Button type="button" variant="outline" size="sm" onClick={() => inputRef.current?.click()}>{t("branding.faviconChoose")}</Button>
				<Button type="button" variant="ghost" size="sm" onClick={() => onChange("remove")}>{t("branding.faviconReset")}</Button>
			</div>
		</Field>
	);
}
