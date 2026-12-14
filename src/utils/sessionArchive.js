// Naming + detection of the credential archives produced by POST /repair.
//
// Both sides live here on purpose: the endpoint that CREATES
// `sessions/<id>.rejected-<stamp>[-<rand>]` and the SessionManager code that
// must SKIP those folders. Keeping the format in one module is what stops the
// detector drifting away from the writer.

/**
 * Matches the archive suffix only, anchored at the end of the folder name.
 *
 * Timestamp produced by `new Date().toISOString().replace(/[:.]/g, "-")`:
 *   2026-12-14T13-58-01-750Z
 * Optionally followed by the collision-avoidance suffix added by
 * buildRejectedArchivePath(): `-a1b2c3`.
 *
 * Anchoring (instead of a loose `includes(".rejected-")`) is deliberate: a
 * legitimate session id that merely CONTAINS ".rejected-" must not disappear
 * from listSessions()/restoreSessions().
 */
const REJECTED_ARCHIVE_SUFFIX_RE =
    /\.rejected-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(?:-[a-z0-9]{1,12})?$/;

/**
 * True when a folder name is a rejected-credential archive (never a session).
 *
 * @param {string} name - Folder name directly under the sessions directory.
 * @returns {boolean}
 */
export function isRejectedArchiveName(name) {
    return typeof name === "string" && REJECTED_ARCHIVE_SUFFIX_RE.test(name);
}

/**
 * Build a free archive path for `sessionDir`.
 *
 * Two repairs landing in the same millisecond would otherwise produce the
 * identical path, and `fs.rename` would clobber the first archive. The readable
 * timestamp prefix is kept; a short random suffix disambiguates, and the
 * existence check (not just randomness) guarantees the target is free.
 *
 * @param {string} sessionDir - Absolute path of the live session directory.
 * @param {(target: string) => Promise<boolean>} isTaken - Existence predicate.
 * @returns {Promise<string>} An archive path that does not exist yet.
 * @throws {Error} If no free path could be found within the bound.
 */
export async function buildRejectedArchivePath(sessionDir, isTaken) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");

    for (let attempt = 0; attempt < 10; attempt++) {
        const random = Math.random().toString(36).slice(2, 8);
        const candidate = `${sessionDir}.rejected-${stamp}-${random}`;
        if (!(await isTaken(candidate))) return candidate;
    }

    // Practically unreachable; fail loudly instead of overwriting an archive.
    throw new Error(
        `Could not find a free archive path for ${sessionDir} (timestamp ${stamp}).`
    );
}
