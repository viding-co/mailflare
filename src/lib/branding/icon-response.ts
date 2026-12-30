import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { appSettings } from "@/db/schema";
import { getLicenseEntitlements } from "@/lib/licenses/service";
import { APP_SETTINGS_ID, BRANDING_FAVICON_KEY } from "./service";

async function getDefaultIcon(env: CloudflareEnv): Promise<Response> {
	const asset = await env.ASSETS.fetch("https://mailflare.local/icon-96.png");
	const headers = new Headers(asset.headers);
	// The asset binding defaults to revalidation; this endpoint uses a versioned URL on changes.
	if (asset.ok) headers.set("Cache-Control", "public, max-age=3600");
	return new Response(asset.body, {
		status: asset.status,
		statusText: asset.statusText,
		headers,
	});
}

/** The uploaded app icon. For the browser tab, a separate favicon comes first when there is one. */
export async function getBrandingIconResponse(env: CloudflareEnv, use: "app" | "favicon"): Promise<Response> {
	if (!(await getLicenseEntitlements(env)).canCustomizeBranding) return getDefaultIcon(env);
	try {
		let object = use === "favicon" ? await env.BUCKET.get(BRANDING_FAVICON_KEY) : null;
		if (!object) {
			const [settings] = await getDb(env)
				.select({ iconKey: appSettings.iconKey })
				.from(appSettings)
				.where(eq(appSettings.id, APP_SETTINGS_ID))
				.limit(1);
			if (settings?.iconKey) object = await env.BUCKET.get(settings.iconKey);
		}
		if (object) {
			return new Response(object.body, {
				headers: {
					"Content-Type": object.httpMetadata?.contentType ?? "image/png",
					// Changing the icon bumps the `v` query in this tab; other tabs pick it up within the hour.
					"Cache-Control": "public, max-age=3600",
					"X-Content-Type-Options": "nosniff",
				},
			});
		}
	} catch {
		// Use the packaged icon until the branding migration is available.
	}
	return getDefaultIcon(env);
}
