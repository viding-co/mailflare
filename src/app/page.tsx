import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";

export const dynamic = "force-dynamic";

// Fork change: no public landing page. Signed-in users go to the inbox, everyone else to sign-in
// (which itself sends a fresh install to /setup).
export default async function HomePage() {
  const sessionUser = await getCurrentUser(getEnv()).catch(() => null);
  redirect(sessionUser && !sessionUser.disabled ? "/inbox" : "/login");
}
