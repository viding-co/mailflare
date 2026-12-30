import { getBrandingIconResponse } from "@/lib/branding/icon-response";
import { getEnvAsync } from "@/lib/cloudflare";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET() {
	return getBrandingIconResponse(await getEnvAsync(), "favicon");
}
