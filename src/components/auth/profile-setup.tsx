"use client";

import { useEffect, useState } from "react";
import { LoaderCircle, User } from "@/components/icons";
import { AuthShell } from "@/components/auth/auth-shell";
import { useLanguage } from "@/components/language-provider";
import { ProfileAvatarForm } from "@/components/settings/profile-avatar-form";
import { Alert, Button, Field, Input } from "@/design-system";
import { clearCurrentUserCache, fetchSessionInfo } from "@/hooks/use-current-user";
import { authFetch } from "@/lib/auth/client";
import { logoutClientSession } from "@/lib/auth/logout";
import { PROFILE_AVATAR_CHANGED_EVENT } from "@/lib/profile/avatar-client";
import type { ProfileSetupProps } from "./auth-guard-types";

/** Stands in for the whole app until the account has a real name and a picture. */
export function ProfileSetup({ user, onDone }: ProfileSetupProps) {
	const { t } = useLanguage();
	const [name, setName] = useState(user.missingProfile.includes("name") ? "" : user.name);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);

	// "Add a picture" must not stay on screen once there is one.
	useEffect(() => {
		const clear = () => setError(null);
		window.addEventListener(PROFILE_AVATAR_CHANGED_EVENT, clear);
		return () => window.removeEventListener(PROFILE_AVATAR_CHANGED_EVENT, clear);
	}, []);

	async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setSaving(true);
		setError(null);
		try {
			if (name.trim() !== user.name) {
				const response = await authFetch("/api/settings/profile", {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ name, resetEmail: user.resetEmail ?? "" }),
				});
				if (!response.ok) throw new Error(t("settings.profile.updateFailed"));
			}
			// The server decides what is still missing, the picture included.
			clearCurrentUserCache();
			const missing = (await fetchSessionInfo({ fresh: true }))?.user?.missingProfile;
			if (!missing) throw new Error(t("auth.serverUnreachable"));
			if (missing.length) setError(t(missing.includes("avatar") ? "profileSetup.addPhoto" : "profileSetup.changeName"));
			else onDone();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : t("settings.profile.updateFailed"));
		} finally {
			setSaving(false);
		}
	}

	async function signOut() {
		const switched = await logoutClientSession();
		window.location.assign(switched ? "/inbox" : "/login");
	}

	return (
		<AuthShell
			icon={User}
			title={t("profileSetup.title")}
			description={t("profileSetup.description")}
			footer={<Button type="button" variant="outline" size="sm" onClick={() => void signOut()}>{t("account.signOut")}</Button>}
		>
			<form onSubmit={onSubmit} className="space-y-5">
				<div className="space-y-1.5">
					<p className="text-sm font-medium">{t("avatar.title")}</p>
					<ProfileAvatarForm initialHasAvatar={user.hasAvatar} colorSeed={user.id} />
				</div>
				<Field label={t("common.name")} htmlFor="profile-setup-name">
					<Input id="profile-setup-name" value={name} onChange={(event) => setName(event.target.value)} autoComplete="name" maxLength={100} required />
				</Field>
				{error && <Alert tone="danger" role="alert">{error}</Alert>}
				<Button type="submit" disabled={saving}>
					{saving && <LoaderCircle className="h-4 w-4 animate-spin" />}
					{t("common.continue")}
				</Button>
			</form>
		</AuthShell>
	);
}
