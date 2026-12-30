import { authFetch } from "@/lib/auth/client";
import type { BrandingFormResponse } from "./types";

export const BRANDING_ICON_ACCEPT = "image/png,image/jpeg,image/webp,image/gif";
export const BRANDING_FAVICON_ACCEPT = `${BRANDING_ICON_ACCEPT},image/x-icon,image/vnd.microsoft.icon,.ico`;

export type FaviconChange = File | "remove" | null;

export async function saveBranding(appName: string, icon: File | null, favicon: FaviconChange): Promise<BrandingFormResponse> {
	const form = new FormData();
	form.set("appName", appName);
	if (icon) form.set("icon", icon, icon.name);
	if (favicon === "remove") form.set("removeFavicon", "true");
	else if (favicon) form.set("favicon", favicon, favicon.name);
	const response = await authFetch("/api/branding", { method: "PUT", body: form });
	const data = (await response.json()) as BrandingFormResponse;
	if (!response.ok) throw new Error(data.error ?? "Unable to save branding");
	return data;
}
