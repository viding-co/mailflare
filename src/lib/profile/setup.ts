export type ProfileField = "name" | "avatar";

/** What a person must still fill in before using the app. New accounts start with the username as their name and no picture. */
export function missingProfileFields(user: { email: string; name: string; avatarKey: string | null }): ProfileField[] {
	const name = user.name.trim();
	const missing: ProfileField[] = [];
	if (!name || name === user.email.split("@")[0]) missing.push("name");
	if (!user.avatarKey) missing.push("avatar");
	return missing;
}
