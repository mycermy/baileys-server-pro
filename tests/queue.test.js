// Regression test for the outbound queue cap.
//
// A negative or non-numeric MAX_QUEUE_SIZE used to pass straight through
// (`parseInt(env) || 100` accepts -1) and made sendMessage()'s drop loop spin
// forever. The constructor must clamp anything unusable to 100.

import test from "node:test";
import assert from "node:assert/strict";

import WhatsappSession from "../src/services/WhatsappSession.js";

/**
 * Construct a session with MAX_QUEUE_SIZE temporarily overridden, restoring
 * the previous value so the next test is unaffected.
 * @param {string} raw
 */
function sessionWithMaxQueueSize(raw) {
    const previous = process.env.MAX_QUEUE_SIZE;
    process.env.MAX_QUEUE_SIZE = raw;
    try {
        return new WhatsappSession("queue-test");
    } finally {
        if (previous === undefined) delete process.env.MAX_QUEUE_SIZE;
        else process.env.MAX_QUEUE_SIZE = previous;
    }
}

test("MAX_QUEUE_SIZE=-1 clamps to 100", () => {
    assert.equal(sessionWithMaxQueueSize("-1").maxQueueSize, 100);
});

test("MAX_QUEUE_SIZE=abc clamps to 100", () => {
    assert.equal(sessionWithMaxQueueSize("abc").maxQueueSize, 100);
});

test("a valid MAX_QUEUE_SIZE is honoured", () => {
    assert.equal(sessionWithMaxQueueSize("7").maxQueueSize, 7);
});
