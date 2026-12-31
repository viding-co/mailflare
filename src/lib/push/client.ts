"use client";

import { authFetch } from "@/lib/auth/client";
import { nextNotificationStep, type NotificationStep } from "./setup";

/** Until when the setup screen stays away. */
const SNOOZE_KEY = "mailflare-notification-setup-snooze";
const SNOOZE_MS = 7 * 86_400_000;
/** Whose mail this browser announces; several accounts can be signed in, and a browser has one subscription. */
const OWNER_KEY = "mailflare-push-owner";

type PushConfigResponse = {
	enabled: boolean;
	publicKey: string | null;
};

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	const buffer = new ArrayBuffer(bytes.byteLength);
	new Uint8Array(buffer).set(bytes);
	return buffer;
}

function decodeBase64Url(value: string): Uint8Array {
	const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
	const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
	const binary = atob(padded);
	return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export function browserSupportsPush(): boolean {
	return (
		typeof window !== "undefined" &&
		window.isSecureContext &&
		"serviceWorker" in navigator &&
		"PushManager" in window &&
		"Notification" in window
	);
}

export async function registerMailflareServiceWorker(): Promise<ServiceWorkerRegistration> {
	if (!("serviceWorker" in navigator)) throw new Error("Service workers are not supported by this browser");
	const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" });
	return registration;
}

async function loadPushConfig(): Promise<PushConfigResponse> {
	const response = await authFetch("/api/push/config", { redirectOnUnauthorized: false });
	if (!response.ok) throw new Error("Failed to load push notification settings");
	return (await response.json()) as PushConfigResponse;
}

async function saveSubscription(subscription: PushSubscription): Promise<void> {
	const json = subscription.toJSON();
	if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
		throw new Error("Browser returned an incomplete push subscription");
	}
	const response = await authFetch("/api/push/subscriptions", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			endpoint: json.endpoint,
			keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
		}),
		redirectOnUnauthorized: false,
	});
	if (!response.ok) {
		const data = (await response.json().catch(() => null)) as { error?: string } | null;
		throw new Error(data?.error || "Failed to save push subscription");
	}
}

export async function getPushState(): Promise<{
	supported: boolean;
	configured: boolean;
	permission: NotificationPermission | "unsupported";
	subscribed: boolean;
}> {
	if (!browserSupportsPush()) {
		return { supported: false, configured: false, permission: "unsupported", subscribed: false };
	}
	const [config, registration] = await Promise.all([
		loadPushConfig(),
		registerMailflareServiceWorker(),
	]);
	const subscription = await registration.pushManager.getSubscription();
	if (subscription && config.enabled && Notification.permission === "granted") {
		await saveSubscription(subscription);
	}
	return {
		supported: true,
		configured: config.enabled && !!config.publicKey,
		permission: Notification.permission,
		subscribed: !!subscription && Notification.permission === "granted",
	};
}

export function snoozeNotificationSetup(): void {
	localStorage.setItem(SNOOZE_KEY, String(Date.now() + SNOOZE_MS));
}

/**
 * Ties this browser's subscription to the current sign-in (it ends with the old one), and
 * tells what a phone still has to do when there is no subscription.
 */
async function prepareNotifications(userId: string): Promise<NotificationStep | null> {
	const supportsPush = browserSupportsPush();
	const step = nextNotificationStep({
		userAgent: navigator.userAgent,
		maxTouchPoints: navigator.maxTouchPoints,
		supportsPush,
		permission: supportsPush ? Notification.permission : "unsupported",
		snoozed: Number(localStorage.getItem(SNOOZE_KEY)) > Date.now(),
	});
	const granted = supportsPush && Notification.permission === "granted";
	if ((!step && !granted) || !(await loadPushConfig()).enabled) return null;
	const subscription = granted ? await (await registerMailflareServiceWorker()).pushManager.getSubscription() : null;
	if (!subscription) return step;
	const owner = localStorage.getItem(OWNER_KEY);
	if (!owner || owner === userId) {
		await saveSubscription(subscription);
		localStorage.setItem(OWNER_KEY, userId);
	}
	return null;
}

let preparation: Promise<NotificationStep | null> | null = null;

/** Runs once per page load. */
export function getNotificationStep(userId: string): Promise<NotificationStep | null> {
	preparation ??= prepareNotifications(userId).catch(() => null);
	return preparation;
}

export function finishNotificationSetup(): void {
	preparation = Promise.resolve(null);
}

export async function enablePushNotifications(): Promise<void> {
	if (!browserSupportsPush()) throw new Error("Push notifications are not supported by this browser");
	const permission = await Notification.requestPermission();
	if (permission !== "granted") throw new Error("Notification permission was not granted");

	const config = await loadPushConfig();
	if (!config.enabled || !config.publicKey) throw new Error("Push notifications are not configured on this server");

	const registration = await registerMailflareServiceWorker();
	let subscription = await registration.pushManager.getSubscription();
	if (!subscription) {
		subscription = await registration.pushManager.subscribe({
			userVisibleOnly: true,
			applicationServerKey: toArrayBuffer(decodeBase64Url(config.publicKey)),
		});
	}

	try {
		await saveSubscription(subscription);
		// The account that is signed in now takes it over at the next page load.
		localStorage.removeItem(OWNER_KEY);
	} catch (error) {
		await subscription.unsubscribe().catch(() => false);
		throw error;
	}
}

export async function disablePushNotifications(): Promise<void> {
	if (!("serviceWorker" in navigator)) return;
	const registration = await navigator.serviceWorker.getRegistration("/");
	const subscription = await registration?.pushManager.getSubscription();
	if (!subscription) return;

	const response = await authFetch("/api/push/subscriptions", {
		method: "DELETE",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ endpoint: subscription.endpoint }),
		redirectOnUnauthorized: false,
	});
	if (!response.ok) throw new Error("Failed to disable push notifications");
	await subscription.unsubscribe();
	// Switched off on purpose: do not bring it up again.
	localStorage.setItem(SNOOZE_KEY, String(Number.MAX_SAFE_INTEGER));
}

export async function hasActivePushSubscription(): Promise<boolean> {
	if (!("serviceWorker" in navigator) || Notification.permission !== "granted") return false;
	const [registration, config] = await Promise.all([
		navigator.serviceWorker.getRegistration("/"),
		loadPushConfig(),
	]);
	if (!config.enabled) return false;
	return !!(await registration?.pushManager.getSubscription());
}
