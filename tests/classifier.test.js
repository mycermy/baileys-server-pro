// Regression tests for the disconnect classifier that drives the production
// recovery path (transient reconnect vs. terminal needs_repair).
//
// Run with the BUILT-IN Node test runner — no dependency:
//   npm test          (node --test tests/)
//
// The real WhatsappSession class is imported; nothing here reimplements the
// classification logic, so a change in production behaviour fails the suite.

import test from "node:test";
import assert from "node:assert/strict";

import WhatsappSession from "../src/services/WhatsappSession.js";

/**
 * Build a minimal session instance. The constructor only reads env vars and
 * sets fields — it does not open a socket or touch the filesystem.
 */
function makeSession(sessionId = "test-session") {
    return new WhatsappSession(sessionId);
}

/**
 * Build a Baileys-shaped disconnect error.
 * @param {string} message
 * @param {object} [data]
 */
function boom(message, data) {
    return { message, data };
}

test("500 + 'Stream Errored (ack)' is TRANSIENT (production recovered every ~50 min)", () => {
    const session = makeSession();
    const result = session._classifyDisconnect(
        boom("Stream Errored (ack)", { reason: "ack" }),
        500
    );

    assert.equal(result.permanent, false);
    assert.match(result.reason, /statusCode=500/);
    assert.match(result.reason, /Stream Errored \(ack\)/);
});

test("500 + 'Connection Failure' is PERMANENT (2026-12-14 production failure)", () => {
    const session = makeSession();
    const result = session._classifyDisconnect(
        boom("Connection Failure", { reason: "failure" }),
        500
    );

    assert.equal(result.permanent, true);
    assert.match(result.reason, /connection_failure/);
    assert.match(result.reason, /statusCode=500/);
});

test("401, 403 and 411 are PERMANENT", () => {
    const session = makeSession();

    for (const statusCode of [401, 403, 411]) {
        const result = session._classifyDisconnect(
            boom(`http ${statusCode}`, {}),
            statusCode
        );
        assert.equal(
            result.permanent,
            true,
            `statusCode ${statusCode} must be permanent`
        );
        assert.match(result.reason, new RegExp(`http_${statusCode}`));
    }
});

test("408, 428, 503, 515 and undefined are TRANSIENT", () => {
    const session = makeSession();

    for (const statusCode of [408, 428, 503, 515, undefined]) {
        const result = session._classifyDisconnect(
            boom("transient close", {}),
            statusCode
        );
        assert.equal(
            result.permanent,
            false,
            `statusCode ${statusCode} must be transient`
        );
    }
});

test("reason string carries 'biz vname fetch error' when present in the error", () => {
    const session = makeSession();
    const result = session._classifyDisconnect(
        boom("biz vname fetch error", { reason: "biz vname fetch error" }),
        500
    );

    // Not one of the permanent signals, so the detail string must still make
    // the cause legible in the logs.
    assert.equal(result.permanent, false);
    assert.match(result.reason, /biz vname fetch error/);
});
