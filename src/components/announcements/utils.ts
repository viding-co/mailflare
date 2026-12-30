import { authFetch } from "@/lib/auth/client";
import type { AuthFetchOptions } from "@/lib/auth/client-types";
import { formatUserDate } from "@/lib/time/utils";

/** `authFetch` for the announcement API: throws the server's `error`, or `fallback` when it sent none. */
export async function requestJson<T>(url: string, fallback: string, init?: AuthFetchOptions): Promise<T> {
	const response = await authFetch(url, init);
	const data = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
	if (!response.ok || !data) throw new Error(data?.error ?? fallback);
	return data;
}

export function formatAnnouncementTime(value: string): string {
	return formatUserDate(value, { dateStyle: "medium", timeStyle: "short" });
}
