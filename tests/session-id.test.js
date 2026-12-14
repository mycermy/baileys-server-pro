// Regression tests for the session-id allowlist.
//
// `sessionId` is joined onto the sessions directory and, from POST /repair,
// passed to fs.rename() — a path-traversal-shaped id must never be accepted.
// The real validator is imported so the endpoint and these assertions cannot
// drift.

import test from "node:test";
import assert from "node:assert/strict";

import { isValidSessionId } from "../src/api/controllers/session.controller.js";

const ACCEPTED = [
    "MNG_AUTOSERV",
    "MNG_AUTOSERV_KEPALA_BATAS",
    "ZRInvois",
    "ZRWorkshop_Demo",
];

const REJECTED = ["../etc", "..", ".", "a/b", "a\\b", "x..y", ""];

test("accepts the production session ids", () => {
    for (const id of ACCEPTED) {
        assert.equal(isValidSessionId(id), true, `"${id}" must be accepted`);
    }
});

test("rejects traversal / separator / empty ids", () => {
    for (const id of REJECTED) {
        assert.equal(isValidSessionId(id), false, `"${id}" must be rejected`);
    }
});

test("rejects non-string values", () => {
    for (const value of [undefined, null, 42, {}, [], true]) {
        assert.equal(
            isValidSessionId(value),
            false,
            `${String(value)} must be rejected`
        );
    }
});
