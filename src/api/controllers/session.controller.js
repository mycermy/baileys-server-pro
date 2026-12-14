import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import SessionManager from "../../services/SessionManager.js";
import logger from "../../utils/logger.js";
import { resolvePN } from "../../services/LidResolver.js";
import { buildRejectedArchivePath } from "../../utils/sessionArchive.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SESSIONS_DIR = path.join(__dirname, "..", "..", "..", "sessions");

/**
 * Session ids with a repair currently in progress.
 *
 * Two overlapping POST /repair calls for the same session both reach
 * buildRejectedArchivePath()/fs.rename() and rename the directory out from
 * under each other. The second call is answered without touching the
 * filesystem; the id is released in a `finally` so a failed repair can be
 * retried immediately.
 *
 * Module-level (not a class field) because Express invokes route handlers
 * without binding `this` to the controller instance.
 */
const repairsInFlight = new Set();

/**
 * Session ids end up in `path.join(SESSIONS_DIR, sessionId)` and — from
 * repair() — in `fs.rename()`. They must therefore never carry path
 * separators or `..` segments, or an authenticated caller could point the
 * repair endpoint at an arbitrary directory.
 *
 * One helper for every entry point (start + repair) so the rules cannot drift.
 * All production ids pass: MNG_AUTOSERV, MNG_AUTOSERV_KEPALA_BATAS, ZRInvois,
 * ZRWorkshop_Demo.
 */
const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * @param {unknown} sessionId
 * @returns {boolean} True only for a short, flat, safe session id.
 */
function isValidSessionId(sessionId) {
    if (typeof sessionId !== "string") return false;
    if (!SESSION_ID_RE.test(sessionId)) return false;
    // The class allows "." so these three must be rejected explicitly.
    if (sessionId === "." || sessionId === "..") return false;
    if (sessionId.includes("..")) return false;
    if (sessionId.includes("/") || sessionId.includes("\\")) return false;
    return true;
}

/**
 * Check whether a filesystem path exists (fs/promises has no exists()).
 *
 * Module-level on purpose: Express invokes route handlers without binding
 * `this`, so a `this._pathExists()` helper on the class would throw
 * "Cannot read properties of undefined" at request time.
 *
 * @param {string} target
 * @returns {Promise<boolean>}
 */
async function pathExists(target) {
    try {
        await fs.access(target);
        return true;
    } catch {
        return false;
    }
}

/**
 * SessionController
 * Handles WhatsApp session lifecycle: start, status, QR code retrieval, sending messages, and ending sessions.
 */
class SessionController {
    /**
     * Start a new WhatsApp session.
     * @async
     * @param {import('express').Request} req - Express request object. Requires sessionId and optional webhook in body.
     * @param {import('express').Response} res - Express response object.
     * @returns {Promise<void>}
     */
    async start(req, res) {
        const { sessionId, webhook } = req.body;
        if (!sessionId) {
            return res.status(400).json({
                success: false,
                message: "The sessionId field is required.",
            });
        }

        // Validate BEFORE anything touches the filesystem — SessionManager
        // builds `sessions/<sessionId>` from this value.
        if (!isValidSessionId(sessionId)) {
            return res.status(400).json({
                success: false,
                message: "Invalid session id.",
            });
        }

        // A scoped key may only start/re-start its own session
        const scope = req.apiKeyScope;
        if (scope && req.body.sessionId !== scope) {
            return res.status(403).json({
                success: false,
                message: "Forbidden: this API key is not scoped to that session.",
            });
        }

        try {
            await SessionManager.startSession(sessionId, webhook);
            res.status(200).json({
                success: true,
                message:
                    "The session is starting. Check the status to get the QR code.",
                sessionId: sessionId,
            });
        } catch (error) {
            logger.error({ error }, `Error starting the session ${sessionId}`);
            res.status(500).json({
                success: false,
                message: "Error starting the session.",
                error: error.message,
            });
        }
    }

    /**
     * Get the status of a WhatsApp session.
     * @async
     * @param {import('express').Request} req - Express request object. Requires sessionId in params.
     * @param {import('express').Response} res - Express response object.
     * @returns {Promise<void>}
     */
    async getStatus(req, res) {
        const { sessionId } = req.params;
        const session = SessionManager.getSession(sessionId);

        if (!session) {
            return res
                .status(404)
                .json({ success: false, message: "Session not found." });
        }

        res.status(200).json({
            success: true,
            sessionId: session.sessionId,
            status: session.status,
            qr: session.qr,
            // Additive repair-state fields. Laravel only reads `status`, so
            // extra keys are backward-compatible.
            needsRepair: session.status === "needs_repair",
            repairReason: session.repairReason ?? null,
            pendingMessages: session.messageQueue?.length ?? 0,
        });
    }

    /**
     * Get the QR code for a WhatsApp session.
     * If session failed, it will restart and generate a new QR.
     * @async
     * @param {import('express').Request} req - Express request object. Requires sessionId in params.
     * @param {import('express').Response} res - Express response object.
     * @returns {Promise<void>}
     */
    async getQrCode(req, res) {
        const { sessionId } = req.params;
        const session = SessionManager.getSession(sessionId);

        if (!session) {
            return res
                .status(404)
                .json({ success: false, message: "Session not found." });
        }

        // A needs_repair session holds credentials WhatsApp rejected. Calling
        // init() again would take the LOGIN path (no QR is ever emitted), so
        // this endpoint must not restart it — and must not wipe the session
        // either (the Laravel cron wasap:check-sessions polls this every 15
        // minutes). Only POST /repair can recover it.
        if (session.status === "needs_repair") {
            return res.status(200).json({
                success: true,
                status: "needs_repair",
                needsRepair: true,
                qr: null,
                message:
                    "Session requires re-pairing. POST /repair to start a fresh pairing.",
            });
        }

        // If session failed, restart it here.
        if (session.status === "max_retries_reached") {
            logger.info(
                `[${sessionId}] QR requested for a failed session. Restarting from 'qr'`
            );

            session.retryCount = 0;
            session.status = "starting";
            await session.init();

            setTimeout(() => {
                res.status(200).json({
                    success: true,
                    qr: session.qr,
                    message:
                        "Process of connection restarted. New QR generated.",
                });
            }, 2000);
            return;
        }

        if (session.status === "open") {
            return res.status(200).json({
                success: true,
                qr: null,
                message: "The session is already connected.",
            });
        }

        if (!session.qr) {
            return res.status(200).json({
                success: true,
                qr: null,
                message:
                    "The QR code is not available or is being generated.",
            });
        }

        res.status(200).json({
            success: true,
            qr: session.qr,
        });
    }

    /**
     * Re-pair a session whose credentials WhatsApp has permanently rejected.
     *
     * The rejected credential files are ARCHIVED (never deleted) to
     * `sessions/<sessionId>.rejected-<ISO timestamp>`, a fresh empty session
     * directory is created with the same webhookUrl, and init() is restarted so
     * Baileys takes the REGISTRATION path and emits a QR.
     *
     * @async
     * @param {import('express').Request} req - Express request object. Requires sessionId in params.
     * @param {import('express').Response} res - Express response object.
     * @returns {Promise<void>}
     */
    async repair(req, res) {
        const { sessionId } = req.params;

        // Validate BEFORE any filesystem use: sessionId is joined onto
        // SESSIONS_DIR and then renamed, so `../` segments would turn this
        // endpoint into an arbitrary-directory rename.
        if (!isValidSessionId(sessionId)) {
            return res.status(400).json({
                success: false,
                message: "Invalid session id.",
            });
        }

        const session = SessionManager.getSession(sessionId);

        if (!session) {
            return res
                .status(404)
                .json({ success: false, message: "Session not found." });
        }

        // A second repair for the same session must not rename the directory
        // while the first is mid-swap. Answered BEFORE any filesystem access.
        if (repairsInFlight.has(sessionId)) {
            logger.warn(
                `[${sessionId}] Duplicate repair request ignored — one is already in progress.`
            );
            return res.status(200).json({
                success: false,
                message: "A repair for this session is already in progress.",
            });
        }

        // Reserve this session id for the duration of the repair so a
        // concurrent POST /repair is answered without touching the disk.
        repairsInFlight.add(sessionId);

        try {
            // Precondition: only a session WhatsApp permanently rejected may be
            // archived. Without this, POST /repair on an open/connecting session
            // renamed the LIVE credential directory away and re-initialised,
            // silently unpairing a working device. `force` remains available for
            // genuinely stuck sessions.
            const force =
                req.query?.force === "1" ||
                req.query?.force === "true" ||
                req.body?.force === true ||
                req.body?.force === "1" ||
                req.body?.force === "true";

            if (session.status !== "needs_repair" && !force) {
                return res.status(200).json({
                    success: false,
                    sessionId: sessionId,
                    status: session.status,
                    needsRepair: false,
                    message: `Session is not in needs_repair (status: ${session.status}). Pass force=1 to re-pair anyway.`,
                });
            }

            if (session.status !== "needs_repair") {
                logger.warn(
                    `[${sessionId}] Forced repair requested for a session in status "${session.status}" — archiving live credentials.`
                );
            }

            const sessionDir = path.join(SESSIONS_DIR, sessionId);
            const metadataPath = path.join(sessionDir, "metadata.json");

            // Quiesce the socket BEFORE the directory swap. Baileys' saveCreds
            // writes into the path captured by useMultiFileAuthState() at init time;
            // if the socket is still alive after the rename it keeps flushing
            // credentials — into the archived directory, or into the freshly
            // recreated one, corrupting the new pairing. Same teardown as
            // WhatsappSession.init(): drop listeners, end, then null the reference
            // so late events are ignored by the identity guard.
            if (session.sock) {
                const previous = session.sock;
                try {
                    previous.ev?.removeAllListeners?.();
                } catch (error) {
                    logger.debug(
                        `[${sessionId}] Could not remove listeners from the socket before repair: ${error.message}`
                    );
                }
                try {
                    previous.end(undefined);
                } catch (error) {
                    logger.debug(
                        `[${sessionId}] Could not end the socket before repair: ${error.message}`
                    );
                }
                session.sock = null;
            }

            // Preserve the webhook URL: it is the only metadata the caller cannot
            // re-derive from the in-memory instance after the directory is archived.
            let webhookUrl = session.webhookUrl ?? null;
            try {
                const raw = await fs.readFile(metadataPath, "utf-8");
                const metadata = JSON.parse(raw);
                if (metadata.webhookUrl !== undefined) {
                    webhookUrl = metadata.webhookUrl || null;
                }
            } catch (error) {
                logger.warn(
                    `[${sessionId}] Could not read metadata.json before repair, keeping in-memory webhook: ${error.message}`
                );
            }

            try {
                // Archive the rejected credentials — never hard-delete, they must
                // stay recoverable for forensic purposes. The helper keeps the
                // readable timestamp and adds a random suffix so two repairs in the
                // same millisecond cannot clobber each other.
                const archivePath = await buildRejectedArchivePath(
                    sessionDir,
                    pathExists
                );

                if (await pathExists(sessionDir)) {
                    await fs.rename(sessionDir, archivePath);
                    logger.warn(
                        `[${sessionId}] Rejected credentials archived to ${path.basename(archivePath)}`
                    );
                }

                // Recreate the session directory with the same metadata shape that
                // SessionManager.startSession() writes.
                await fs.mkdir(sessionDir, { recursive: true });
                const metadata = {
                    sessionId: sessionId,
                    webhookUrl: webhookUrl,
                    createdAt: new Date().toISOString(),
                };
                await fs.writeFile(
                    metadataPath,
                    JSON.stringify(metadata, null, 2)
                );

                // Reset the in-memory state before starting a fresh pairing.
                session.retryCount = 0;
                session.failedAt = null;
                session.repairReason = null;
                // Cleared IN PLACE: an in-flight processMessageQueue() still holds
                // this array reference and would otherwise `unshift()` a stale job
                // onto the array we no longer read.
                session.messageQueue.length = 0;
                session.status = "starting";
                session.qr = null;

                await session.init();

                // init() is async and the QR arrives on the connection.update
                // event — give it a moment, same precedent as getQrCode().
                setTimeout(() => {
                    res.status(200).json({
                        success: true,
                        sessionId: sessionId,
                        status: session.status,
                        qr: session.qr,
                        message:
                            "Pairing restarted. Scan the QR code to re-link the device.",
                    });
                }, 2000);
            } catch (error) {
                logger.error({ error }, `Error repairing the session ${sessionId}`);
                res.status(500).json({
                    success: false,
                    message: "Error repairing the session.",
                    error: error.message,
                });
            }
        } finally {
            // Always release: a failed repair must be retryable, and a
            // leaked id would permanently block the endpoint.
            repairsInFlight.delete(sessionId);
        }
    }

    /**
     * Send a text message using a WhatsApp session.
     * @async
     * @param {import('express').Request} req - Express request object. Requires sessionId in params and number/message in body.
     * @param {import('express').Response} res - Express response object.
     * @returns {Promise<void>}
     */
    async sendMessage(req, res) {
        const { sessionId } = req.params;
        const { number, message } = req.body;

        if (!number || !message) {
            return res.status(400).json({
                success: false,
                message: "The number and message fields are required.",
            });
        }

        const session = SessionManager.getSession(sessionId);

        if (!session) {
            return res
                .status(404)
                .json({ success: false, message: "Session not found." });
        }

        try {
            const result = await session.sendMessage(number, message);
            // Propagate the session's own verdict. `success` was hard-coded to
            // true, so the needs_repair refusal ({ success: false }) reached the
            // caller as a successful send and Laravel counted it as delivered.
            // The queued branch reports success:true and _performSendMessage
            // returns the raw Baileys object (success === undefined, and
            // `undefined !== false` is true), so only a real refusal flips it.
            const sent = result?.success !== false;
            res.status(200).json({
                success: sent,
                message: sent
                    ? "Message sent successfully."
                    : result?.message || "Message was not sent.",
                details: result,
            });
        } catch (error) {
            logger.error(
                { error },
                `Error sending message from ${sessionId}`
            );

            // Check if it's a rate limit error
            if (error.message.includes('rate limit')) {
                return res.status(429).json({
                    success: false,
                    message: "Rate limit exceeded.",
                    error: error.message,
                });
            }

            res.status(500).json({
                success: false,
                message: "Error sending the message.",
                error: error.message,
                details: {
                    statusCode: error.output?.statusCode ?? error.status ?? null,
                    data: error.data ?? null,
                },
            });
        }
    }

    /**
     * Updates the WhatsApp Status (story) for a session.
     * Supports text statuses (JSON) and media statuses (multipart with
     * an image/video file + optional caption).
     * @async
     * @param {import('express').Request} req - Express request object. Requires sessionId in params and text in body.
     * @param {import('express').Response} res - Express response object.
     * @returns {Promise<void>}
     */
    async updateStatus(req, res) {
        const { sessionId } = req.params;
        const { text, backgroundColor, statusJidList } = req.body;
        const file = req.file; // multer — present for media statuses

        if (!text && !file) {
            return res.status(400).json({
                success: false,
                message: "The text field (or a media file) is required.",
            });
        }

        const session = SessionManager.getSession(sessionId);

        if (!session) {
            if (file) await fs.unlink(file.path);
            return res
                .status(404)
                .json({ success: false, message: "Session not found." });
        }

        try {
            const result = await session.sendStatus(
                text || "",
                backgroundColor || "#128C7E",
                file ? file.path : null,
                file ? (file.mimetype.startsWith("video") ? "video" : "image") : "image",
                Array.isArray(statusJidList) ? statusJidList : null
            );
            if (file) await fs.unlink(file.path); // clean up uploaded temp file
            res.status(200).json({
                success: true,
                message: "Status updated successfully.",
                details: result,
            });
        } catch (error) {
            if (file) await fs.unlink(file.path);
            logger.error(
                { error },
                `Error updating status from ${sessionId}`
            );

            if (error.message.includes("rate limit")) {
                return res.status(429).json({
                    success: false,
                    message: "Rate limit exceeded.",
                    error: error.message,
                });
            }

            res.status(500).json({
                success: false,
                message: "Error updating the status.",
                error: error.message,
            });
        }
    }

    /**
     * Sends an image message using a WhatsApp session.
     * Requires the session to be open. Handles file upload via Multer.
     * @async
     * @param {import('express').Request} req - Express request object. Requires sessionId in params, number and optional caption in body, and an image file from Multer.
     * @param {import('express').Response} res - Express response object.
     * @returns {Promise<void>}
     * @throws {Error} If the session is not found, required parameters are missing, or an error occurs during image sending.
     */
    async sendImage(req, res) {
        const { sessionId } = req.params;
        const { number, caption } = req.body;
        const file = req.file; // multer gives us the uploaded file here

        if (!number || !file) {
            if (file) await fs.unlink(file.path); // Clean up if something else was missing
            return res.status(400).json({
                success: false,
                message: "The number and image file are required.",
            });
        }

        const session = SessionManager.getSession(sessionId);
        if (!session) {
            await fs.unlink(file.path); // Clean the file if the session does not exist
            return res
                .status(404)
                .json({ success: false, message: "Session not found." });
        }

        let rateLimitError = false;

        try {
            const result = await session.sendImage(number, file.path, caption);
            res.status(200).json({
                success: true,
                message: "Image sent successfully.",
                details: result,
            });
        } catch (error) {
            logger.error(
                { error },
                `Error sending image from ${sessionId}`
            );

            // Check if it's a rate limit error
            if (error.message.includes('rate limit')) {
                rateLimitError = true;
                return res.status(429).json({
                    success: false,
                    message: "Rate limit exceeded.",
                    error: error.message,
                });
            }

            res.status(500).json({
                success: false,
                message: "Error sending the image.",
                error: error.message,
            });
        } finally {
            if (!rateLimitError) {
                await fs.unlink(file.path);
            }
        }
    }

    /**
     * Sends a document message using a WhatsApp session.
     * Requires the session to be open. Handles file upload via Multer.
     * @async
     * @param {import('express').Request} req - Express request object. Requires sessionId in params, number and optional caption in body, and a document file from Multer.
     * @param {import('express').Response} res - Express response object.
     * @returns {Promise<void>}
     * @throws {Error} If the session is not found, required parameters are missing, or an error occurs during document sending.
     */
    async sendDocument(req, res) {
        const { sessionId } = req.params;
        const { number, caption } = req.body;
        const file = req.file;

        if (!number || !file) {
            if (file) await fs.unlink(file.path);
            return res
                .status(400)
                .json({
                    success: false,
                    message:
                        "The number and document file are required.",
                });
        }

        const session = SessionManager.getSession(sessionId);
        if (!session) {
            await fs.unlink(file.path);
            return res
                .status(404)
                .json({ success: false, message: "Session not found." });
        }

        let rateLimitError = false;

        try {
            // -> Pass the path, original name, mimetype AND caption of the file
            const result = await session.sendDocument(
                number,
                file.path,
                file.originalname,
                file.mimetype,
                caption
            );
            res.status(200).json({
                success: true,
                message: "Document sent successfully.",
                details: result,
            });
        } catch (error) {
            logger.error(
                { error },
                `Error sending document from ${sessionId}`
            );

            // Check if it's a rate limit error
            if (error.message.includes('rate limit')) {
                rateLimitError = true;
                return res.status(429).json({
                    success: false,
                    message: "Rate limit exceeded.",
                    error: error.message,
                });
            }

            res.status(500).json({
                success: false,
                message: "Error sending the document.",
                error: error.message,
            });
        } finally {
            if (!rateLimitError) {
                await fs.unlink(file.path);
            }
        }
    }

    /**
     * End a WhatsApp session and delete its data.
     * @async
     * @param {import('express').Request} req - Express request object. Requires sessionId in params.
     * @param {import('express').Response} res - Express response object.
     * @returns {Promise<void>}
     */
    async end(req, res) {
        const { sessionId } = req.params;
        const result = await SessionManager.endSession(sessionId);

        if (result) {
            res.status(200).json({
                success: true,
                message: "Session closed successfully.",
            });
        } else {
            res.status(404).json({
                success: false,
                message: "Session not found.",
            });
        }
    }

    /**
     * Get the rate limit status for a WhatsApp session.
     * @async
     * @param {import('express').Request} req - Express request object. Requires sessionId in params.
     * @param {import('express').Response} res - Express response object.
     * @returns {Promise<void>}
     */
    async getRateLimitStatus(req, res) {
        const { sessionId } = req.params;
        const session = SessionManager.getSession(sessionId);

        if (!session) {
            return res
                .status(404)
                .json({ success: false, message: "Session not found." });
        }

        const rateLimitStatus = session.getRateLimitStatus();
        res.status(200).json({
            success: true,
            sessionId: sessionId,
            rateLimits: rateLimitStatus,
        });
    }

    /**
     * List all sessions (active in-memory + on-disk).
     * If req.apiKeyScope is a non-empty string (scoped key) only that session is returned.
     * @async
     * @param {import('express').Request} req - Express request object.
     * @param {import('express').Response} res - Express response object.
     * @returns {Promise<void>}
     */
    async listSessions(req, res) {
        try {
            let sessions = SessionManager.listSessions();

            // Scoped key: filter to the single session the key belongs to
            const scope = req.apiKeyScope;
            if (scope) {
                sessions = sessions.filter((s) => s.sessionId === scope);
            }

            res.status(200).json({
                success: true,
                sessions,
                total: sessions.length,
            });
        } catch (error) {
            logger.error({ error }, "Error listing sessions");
            res.status(500).json({
                success: false,
                message: "Error listing sessions.",
                error: error.message,
            });
        }
    }

    /**
     * Resolve a WhatsApp LID (opaque identifier) to a phone number.
     * Returns 200 even when unresolved — an unknown LID is a valid answer.
     * @async
     * @param {import('express').Request} req - Express request object. Requires sessionId and lid in params.
     * @param {import('express').Response} res - Express response object.
     * @returns {Promise<void>}
     */
    async resolveLid(req, res) {
        const { sessionId, lid } = req.params;

        const lidDigits = String(lid).replace(/\D+/g, "");
        if (lidDigits.length < 10) {
            return res.status(400).json({
                success: false,
                message: "Invalid LID. A numeric LID of at least 10 digits is required.",
            });
        }

        if (!SessionManager.getSession(sessionId)) {
            return res.status(404).json({
                success: false,
                message: "Session not found.",
            });
        }

        try {
            const { phoneNumber, source } = await resolvePN(sessionId, lidDigits);
            res.status(200).json({
                success: true,
                sessionId,
                lid: lidDigits,
                phoneNumber: phoneNumber ?? null,
                resolved: phoneNumber !== null,
                source: source ?? null,
            });
        } catch (error) {
            logger.error({ error }, "Error resolving LID");
            res.status(500).json({
                success: false,
                message: "Error resolving LID.",
                error: error.message,
            });
        }
    }
}

/**
 * Instance of SessionController to be used in routes.
 * @type {SessionController}
 */
const sessionController = new SessionController();
// Named export for the id allowlist so it can be asserted independently of
// Express (the repo has no test runner). Additive — nothing else changes.
export { isValidSessionId };
export default sessionController;
