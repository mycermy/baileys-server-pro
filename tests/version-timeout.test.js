// Regression test for the bounded version lookup (MINOR-10).
//
// Both `fetchLatestWaWebVersion()` (sw.js) and `fetchLatestBaileysVersion()`
// (GitHub) call fetch() with no timeout, from inside init(). A hung DNS/TLS
// handshake used to block the whole connect path. resolveWaVersion() must bound
// each lookup and fall through to the next source.
//
// globalThis.fetch is stubbed per process (node --test isolates test files), so
// nothing here touches the real network.

import test from "node:test";
import assert from "node:assert/strict";

process.env.WA_VERSION_FETCH_TIMEOUT_MS = "120";

import WhatsappSession from "../src/services/WhatsappSession.js";

/**
 * Replace global fetch for the duration of `fn`.
 * @param {(url: string) => Promise<Response>|Promise<never>} handler
 * @param {() => Promise<void>} fn
 */
async function withFetch(handler, fn) {
    const original = globalThis.fetch;
    globalThis.fetch = (url, options) => handler(String(url), options);
    try {
        await fn();
    } finally {
        globalThis.fetch = original;
    }
}

test("a hung live lookup times out and falls through to the GitHub version", async () => {
    const previousPin = process.env.WA_VERSION;
    delete process.env.WA_VERSION;

    try {
        await withFetch(
            (url) => {
                if (url.includes("web.whatsapp.com")) {
                    // Never settles: dead DNS / stalled TLS.
                    return new Promise(() => {});
                }
                const body = Array.from({ length: 7 }, (_, index) =>
                    index === 6
                        ? "const version = [2, 3000, 1234567890]"
                        : "// padding"
                ).join("\n");
                return Promise.resolve(new Response(body, { status: 200 }));
            },
            async () => {
                const startedAt = Date.now();
                const version = await WhatsappSession.resolveWaVersion();
                const elapsed = Date.now() - startedAt;

                assert.deepEqual(version, [2, 3000, 1234567890]);
                // Bounded by the timeout, not by the hung request.
                assert.ok(elapsed < 3000, `took ${elapsed}ms — not bounded`);
            }
        );
    } finally {
        if (previousPin === undefined) delete process.env.WA_VERSION;
        else process.env.WA_VERSION = previousPin;
    }
});

test("a WA_VERSION pin still wins when the drift lookup times out", async () => {
    const previousPin = process.env.WA_VERSION;
    process.env.WA_VERSION = "2.3000.111";

    try {
        await withFetch(
            () => new Promise(() => {}),
            async () => {
                const version = await WhatsappSession.resolveWaVersion();
                assert.deepEqual(version, [2, 3000, 111]);
            }
        );
    } finally {
        if (previousPin === undefined) delete process.env.WA_VERSION;
        else process.env.WA_VERSION = previousPin;
    }
});

test("when every lookup times out it returns undefined instead of throwing", async () => {
    const previousPin = process.env.WA_VERSION;
    delete process.env.WA_VERSION;

    try {
        await withFetch(
            () => new Promise(() => {}),
            async () => {
                const version = await WhatsappSession.resolveWaVersion();
                assert.equal(version, undefined);
            }
        );
    } finally {
        if (previousPin === undefined) delete process.env.WA_VERSION;
        else process.env.WA_VERSION = previousPin;
    }
});
