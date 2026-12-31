import assert from "node:assert/strict";
import test from "node:test";
import { nextNotificationStep } from "../src/lib/push/setup.ts";

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1";
const ANDROID = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
const step = (userAgent, device = {}) => nextNotificationStep({ userAgent, maxTouchPoints: 5, supportsPush: true, permission: "default", snoozed: false, ...device });

test("an iPhone installs the app first, then asks for permission inside it", () => {
	const inSafari = { supportsPush: false, permission: "unsupported" };
	assert.equal(step(IPHONE, inSafari), "install");
	assert.equal(step(MAC, inSafari), "install", "an iPad calls itself a Mac");
	assert.equal(step(IPHONE.replace("18_6", "16_3"), inSafari), null, "installing would not help before 16.4");
	assert.equal(step(IPHONE.replace("18_6", "16_4"), inSafari), "install");
	assert.equal(step(IPHONE), "ask");
});

test("Android asks right away, and nobody is asked in vain", () => {
	assert.equal(step(ANDROID), "ask");
	assert.equal(step(ANDROID, { permission: "granted" }), "ask", "allowed, but nothing is subscribed");
	assert.equal(step(ANDROID, { permission: "denied" }), null);
	assert.equal(step(ANDROID, { supportsPush: false, permission: "unsupported" }), null);
	assert.equal(step(ANDROID, { snoozed: true }), null);
	assert.equal(step(IPHONE, { supportsPush: false, snoozed: true }), null);
	assert.equal(step(MAC, { maxTouchPoints: 0 }), null, "computers use Settings");
});
