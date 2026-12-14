import path from "path";
import fs from "fs/promises";
import { fileURLToPath } from "url";

import pino from "pino";
import {
    makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    Browsers, // identiti klien yang diselenggara library, bukan versi Chrome rekaan
    downloadMediaMessage, // -> IMPORTADO PARA DESCARGAR ARCHIVOS
} from "@whiskeysockets/baileys";

import logger from "../utils/logger.js";
import { sendEmailAlert } from "../utils/notification.js";
import SessionManager from "./SessionManager.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Log levels understood by pino. Anything outside this list makes
 * `pino({ level })` THROW ("default level:X must be included in custom
 * levels"), and this constructor is reached from restoreSessions() under
 * server.js, whose catch handler calls process.exit(1) => crash loop. An env
 * var typo must never be fatal, so unknown values fall back to "silent".
 */
const VALID_LOG_LEVELS = new Set([
    "fatal",
    "error",
    "warn",
    "info",
    "debug",
    "trace",
    "silent",
]);

/**
 * Resolve BAILEYS_LOG_LEVEL to a level pino accepts.
 *
 * @param {string|undefined} raw - Raw env value.
 * @returns {string} A member of VALID_LOG_LEVELS.
 */
function resolveBaileysLogLevel(raw) {
    if (raw === undefined || raw === null || raw === "") return "silent";

    const level = String(raw).trim().toLowerCase();
    if (VALID_LOG_LEVELS.has(level)) return level;

    console.warn(
        `Invalid BAILEYS_LOG_LEVEL "${raw}" — expected one of ${[
            ...VALID_LOG_LEVELS,
        ].join(", ")}. Falling back to "silent".`
    );
    return "silent";
}

/**
 * Warn only ONCE per process that email alerting is unavailable. A session that
 * parks in needs_repair must still log, but an unconfigured channel must not
 * produce a warning per reconnect.
 */
let alertingDisabledWarned = false;

/**
 * Minimal HTML escape for values interpolated into an alert email body.
 * @param {unknown} value
 * @returns {string}
 */
function escapeHtml(value) {
    return String(value).replace(
        /[&<>"']/g,
        (char) =>
            ({
                "&": "&amp;",
                "<": "&lt;",
                ">": "&gt;",
                '"': "&quot;",
                "'": "&#39;",
            })[char]
    );
}

/**
 * Represents a WhatsApp session, manages connection, authentication, message queue, and webhook integration.
 */
class WhatsappSession {
    /**
     * Create a new WhatsappSession instance.
     * @param {string} sessionId - Unique session identifier.
     * @param {string|null} [webhookUrl=null] - Optional webhook URL for incoming messages.
     */
    constructor(sessionId, webhookUrl = null) {
        this.sessionId = sessionId;
        this.sock = null;
        // Re-entrancy guard for init(). A concurrent caller joins this promise
        // instead of building a second socket (see init()).
        this._initInFlight = null;
        this.status = "starting";
        this.qr = null;
        // Baileys' own logger. Hidden by default (silent) to avoid log spam, but
        // env-driven so the real disconnect payload can be surfaced on demand:
        //   BAILEYS_LOG_LEVEL=debug
        this.logger = pino({
            level: resolveBaileysLogLevel(process.env.BAILEYS_LOG_LEVEL),
        });
        this.authPath = path.join(
            __dirname,
            "..",
            "..",
            "sessions",
            this.sessionId
        );
        this.retryCount = 0;
        this.failedAt = null;
        this.maxRetry = 5;
        this.webhookUrl = webhookUrl;

        // Terminal state used when WhatsApp permanently rejects the credentials
        // (see _classifyDisconnect). A session in this state requires a human
        // re-pair via POST /api/sessions/:sessionId/repair — it is never
        // auto-revived with the rejected credentials.
        this.repairReason = null;

        // Dedupe stamp for the operator alert raised when the session parks in
        // needs_repair. A reconnect storm must not email on every attempt.
        this._lastNeedsRepairAlertAt = 0;

        this.messageQueue = [];
        this.isProcessingQueue = false;
        // Upper bound on the queue so a permanently dead session cannot grow
        // it without limit. Oldest entries are dropped when the cap is hit.
        // A malformed value is clamped, NOT merely `|| 100`: `||` passes a
        // negative straight through, and a negative cap made the drop loop in
        // sendMessage() compare `length >= cap` forever without ever awaiting.
        const parsedMaxQueueSize = parseInt(
            process.env.MAX_QUEUE_SIZE || "100",
            10
        );
        this.maxQueueSize =
            Number.isFinite(parsedMaxQueueSize) && parsedMaxQueueSize > 0
                ? parsedMaxQueueSize
                : 100;

        // Message history storage for getMessage/msgRetryHandler
        this.messageHistory = new Map();
        this.maxHistorySize = 1000;

        // Known contacts (JIDs) — populated from messaging-history.set and
        // inbound/outbound messages. Used as statusJidList when sending a
        // WhatsApp Status: without it Baileys sends status@broadcast with an
        // EMPTY participant list (groupData is null for status), so WhatsApp
        // has no devices to distribute the status to and contacts never see it.
        this.contacts = new Set();
        this.maxContacts = 5000;

        // Rate limiting properties
        this.messageCount = { hour: 0, day: 0 };
        this.lastReset = { hour: Date.now(), day: Date.now() };
        this.rateLimits = {
            perHour: parseInt(process.env.RATE_LIMIT_PER_HOUR || '100', 10),
            perDay: parseInt(process.env.RATE_LIMIT_PER_DAY || '1000', 10),
            delayBetweenMessages: parseInt(process.env.RATE_LIMIT_DELAY_MS || '2000', 10)
        };
    }

    /**
     * Checks and enforces rate limits before sending messages.
     * @returns {Promise<void>}
     * @throws {Error} If rate limits are exceeded
     */
    async checkRateLimits() {
        const now = Date.now();

        // Reset hourly counter if needed
        if (now - this.lastReset.hour >= 3600000) { // 1 hour = 3600000 ms
            this.messageCount.hour = 0;
            this.lastReset.hour = now;
            logger.info(`[${this.sessionId}] Hourly message counter reset`);
        }

        // Reset daily counter if needed
        if (now - this.lastReset.day >= 86400000) { // 1 day = 86400000 ms
            this.messageCount.day = 0;
            this.lastReset.day = now;
            logger.info(`[${this.sessionId}] Daily message counter reset`);
        }

        // Check rate limits
        if (this.messageCount.hour >= this.rateLimits.perHour) {
            const resetTime = new Date(this.lastReset.hour + 3600000);
            throw new Error(`Hourly rate limit exceeded (${this.rateLimits.perHour} messages/hour). Next reset: ${resetTime.toISOString()}`);
        }

        if (this.messageCount.day >= this.rateLimits.perDay) {
            const resetTime = new Date(this.lastReset.day + 86400000);
            throw new Error(`Daily rate limit exceeded (${this.rateLimits.perDay} messages/day). Next reset: ${resetTime.toISOString()}`);
        }

        // Increment counters
        this.messageCount.hour++;
        this.messageCount.day++;

        // Add delay between messages to prevent rapid sending
        if (this.rateLimits.delayBetweenMessages > 0) {
            await new Promise(resolve => setTimeout(resolve, this.rateLimits.delayBetweenMessages));
        }

        logger.debug(`[${this.sessionId}] Rate limit check passed. Hour: ${this.messageCount.hour}/${this.rateLimits.perHour}, Day: ${this.messageCount.day}/${this.rateLimits.perDay}`);
    }

    /**
     * Gets the current rate limit status for monitoring purposes.
     * @returns {object} Current rate limit status
     */
    getRateLimitStatus() {
        const now = Date.now();
        const hourResetTime = new Date(this.lastReset.hour + 3600000);
        const dayResetTime = new Date(this.lastReset.day + 86400000);

        return {
            hourly: {
                used: this.messageCount.hour,
                limit: this.rateLimits.perHour,
                remaining: Math.max(0, this.rateLimits.perHour - this.messageCount.hour),
                resetTime: hourResetTime.toISOString()
            },
            daily: {
                used: this.messageCount.day,
                limit: this.rateLimits.perDay,
                remaining: Math.max(0, this.rateLimits.perDay - this.messageCount.day),
                resetTime: dayResetTime.toISOString()
            },
            delayBetweenMessages: this.rateLimits.delayBetweenMessages
        };
    }

    /**
     * getMessage function for handling message history retrieval.
     * Required by Baileys for handling deviceSentMessage and retries.
     * @param {object} key - Message key object
     * @returns {Promise<object|undefined>} Message object or undefined
     */
    async getMessage(key) {
        const id = `${key.remoteJid}_${key.id}`;
        const msg = this.messageHistory.get(id);
        
        if (msg) {
            logger.debug(`[${this.sessionId}] Retrieved message from history: ${id}`);
            return msg;
        }
        
        logger.debug(`[${this.sessionId}] Message not found in history: ${id}`);
        return undefined;
    }

    /**
     * Stores a message in history for potential retry.
     * @param {object} msg - Message object to store
     */
    storeMessageInHistory(msg) {
        if (!msg.key) return;
        
        const id = `${msg.key.remoteJid}_${msg.key.id}`;
        this.messageHistory.set(id, msg.message);
        
        // Prevent memory issues by limiting history size
        if (this.messageHistory.size > this.maxHistorySize) {
            const firstKey = this.messageHistory.keys().next().value;
            this.messageHistory.delete(firstKey);
        }
        
        logger.debug(`[${this.sessionId}] Message stored in history: ${id}`);
    }

    /**
     * Upper bound (ms) for a WhatsApp-version network lookup.
     *
     * Both `fetchLatestWaWebVersion()` (sw.js) and `fetchLatestBaileysVersion()`
     * (raw.githubusercontent.com) call `fetch()` with NO timeout, and they run
     * inside init() — a hung DNS/TLS handshake therefore blocked the whole
     * connect path forever. A malformed value falls back to the 5s default
     * rather than disabling the bound.
     *
     * @returns {number}
     * @private
     */
    static _versionFetchTimeoutMs() {
        const parsed = parseInt(
            process.env.WA_VERSION_FETCH_TIMEOUT_MS || "5000",
            10
        );
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 5000;
    }

    /**
     * Reject if `promise` has not settled within `ms`.
     *
     * The losing branch of the race keeps its rejection handler attached, so a
     * late failure from the abandoned lookup is consumed (no unhandled
     * rejection). The timer is deliberately NOT unref'd: it is what guarantees
     * the race settles, and it lives for at most `ms`.
     *
     * @template T
     * @param {Promise<T>} promise - The network lookup to bound.
     * @param {number} ms - Timeout in milliseconds.
     * @returns {Promise<T>}
     * @private
     */
    static _withTimeout(promise, ms) {
        let timer;
        const timeout = new Promise((_resolve, reject) => {
            timer = setTimeout(
                () => reject(new Error(`lookup timed out after ${ms}ms`)),
                ms
            );
        });

        return Promise.race([promise, timeout]).finally(() =>
            clearTimeout(timer)
        );
    }

    /**
     * Resolve the WhatsApp Web client version to advertise during the handshake.
     *
     * `fetchLatestBaileysVersion()` reads the version from the Baileys repo on
     * GitHub, which lags WhatsApp's live client. Once it goes stale WhatsApp
     * rejects the handshake and Baileys reports it as
     * `statusCode: 405, "Connection Failure"` on every session simultaneously
     * (405 is a handshake rejection — it is NOT a logout, which is 401).
     * `fetchLatestWaWebVersion()` reads the live `client_revision` from
     * web.whatsapp.com/sw.js instead.
     *
     * Order: explicit WA_VERSION pin -> live sw.js -> GitHub master -> library default.
     * The pin exists so a broken scrape can be overridden without a rebuild.
     *
     * Every network lookup is bounded by WA_VERSION_FETCH_TIMEOUT_MS (default
     * 5000) so a hung DNS/TLS call cannot block init(). A timeout behaves
     * exactly like the existing fetch failure: it falls through to the next
     * source and never throws out of this method.
     *
     * @returns {Promise<number[]|undefined>} e.g. [2, 3000, 1056633114],
     *   or undefined to let makeWASocket use its own default.
     */
    static async resolveWaVersion() {
        const timeoutMs = WhatsappSession._versionFetchTimeoutMs();
        const pinned = (process.env.WA_VERSION || "").trim();
        if (pinned) {
            const parts = pinned.split(".").map((part) => parseInt(part, 10));
            if (parts.length === 3 && parts.every((part) => Number.isInteger(part))) {
                logger.info(`[version] Using WA_VERSION pin: ${pinned}`);

                // The pin intentionally wins (explicit config must be obeyed),
                // but a stale pin is a silent time bomb. Fetch the live version
                // and warn when it has drifted. Never fatal — and a timed-out
                // lookup is only logged at debug (the pin already resolved the
                // version, so the drift check is purely advisory).
                try {
                    const { version: live } = await WhatsappSession._withTimeout(
                        fetchLatestWaWebVersion(),
                        timeoutMs
                    );
                    if (
                        Array.isArray(live) &&
                        live.length === 3 &&
                        live.join(".") !== parts.join(".")
                    ) {
                        logger.warn(
                            `[version] WA_VERSION pin ${pinned} differs from the live WhatsApp Web version ${live.join(".")} — the pin will go stale. Unset WA_VERSION in production to follow live.`
                        );
                    }
                } catch (error) {
                    logger.debug(
                        `[version] Skipped WA_VERSION drift check (live lookup unavailable or timed out): ${error.message}`
                    );
                }

                return parts;
            }
            logger.warn(
                `[version] Ignoring malformed WA_VERSION="${pinned}" (expected X.Y.Z)`
            );
        }

        try {
            const { version, isLatest } = await WhatsappSession._withTimeout(
                fetchLatestWaWebVersion(),
                timeoutMs
            );
            if (isLatest) {
                logger.info(
                    `[version] Using live WhatsApp Web client version: ${version.join(".")}`
                );
                return version;
            }
        } catch (error) {
            logger.warn(`[version] Could not read live WhatsApp Web version: ${error.message}`);
        }

        try {
            const { version } = await WhatsappSession._withTimeout(
                fetchLatestBaileysVersion(),
                timeoutMs
            );
            logger.warn(
                `[version] Falling back to Baileys GitHub version: ${version.join(".")} — this may be stale and rejected with 405`
            );
            return version;
        } catch (error) {
            logger.error(`[version] Could not resolve any version: ${error.message}`);
            return undefined;
        }
    }

    /**
     * Initializes the WhatsApp socket connection and authentication state.
     *
     * Re-entrant: init() is called concurrently by the reconnect timer
     * (startReconnecting), the SessionManager watchdog (max_retries_reached
     * revival), startSession() on a parked session, GET /qr restarting a failed
     * session, and POST /repair. Without a guard, two calls each built a socket
     * and raced on this.sock — the loser leaked, or its teardown destroyed the
     * winner's fresh socket. A concurrent caller now joins the in-flight
     * attempt and returns (no throw, no second socket).
     *
     * @returns {Promise<void>}
     */
    async init() {
        if (this._initInFlight) {
            logger.debug(
                `[${this.sessionId}] init() already in flight — joining the existing attempt`
            );
            try {
                await this._initInFlight;
            } catch (error) {
                // _init() wraps its body, but a follower must never be handed
                // a rejected promise even if that ever changes.
                logger.error(
                    { error },
                    `[${this.sessionId}] In-flight init() failed while a concurrent caller awaited it`
                );
            }
            return;
        }

        const attempt = this._init();
        this._initInFlight = attempt;
        // Followers await this promise too, so its failure must never surface
        // as an unhandled rejection.
        attempt.catch(() => {});
        try {
            await attempt;
        } catch (error) {
            // _init() already logs and swallows, but init() is awaited by
            // callers that do not catch (e.g. restoreSessions' fire-and-forget
            // startSession). Guarantee it never rejects.
            logger.error(
                { error },
                `[${this.sessionId}] init() attempt failed: ${error.message}`
            );
        } finally {
            // Cleared in `finally` so a failed init can be retried later and a
            // rejection can never leave the guard set. The identity check keeps
            // a still-running newer attempt from having its guard wiped.
            if (this._initInFlight === attempt) {
                this._initInFlight = null;
            }
        }
    }

    /**
     * Single socket bring-up attempt. Only reached through init(), which
     * serialises concurrent callers via `_initInFlight`.
     * @returns {Promise<void>}
     * @private
     */
    async _init() {
        try {
            // Tear down a socket left over from a previous attempt. Without
            // this, every retry leaks a socket plus its listeners.
            if (this.sock) {
                const previous = this.sock;
                try {
                    previous.ev?.removeAllListeners?.();
                } catch (error) {
                    logger.debug(
                        `[${this.sessionId}] Could not remove listeners from the superseded socket: ${error.message}`
                    );
                }
                try {
                    previous.end(undefined);
                } catch (error) {
                    logger.debug(
                        `[${this.sessionId}] Could not end the superseded socket: ${error.message}`
                    );
                }
                // Null it out so the identity guard in handleConnectionUpdate
                // keeps working: a late event from `previous` is emitted with
                // that old socket reference, which no longer equals this.sock
                // (null until the new socket is assigned), so it is ignored.
                this.sock = null;
            }

            const { state, saveCreds } = await useMultiFileAuthState(
                this.authPath
            );
            const version = await WhatsappSession.resolveWaVersion();

            const sock = makeWASocket({
                version,
                auth: state,
                printQRInTerminal: false,
                logger: this.logger,
                // The browser identity is NOT the cause of the 405 handshake
                // rejection — the advertised VERSION is (see resolveWaVersion()).
                // `Browsers.ubuntu("Chrome")` is used only so we stop hard-coding a
                // 2023 client identity; the library keeps this one current.
                browser: Browsers.ubuntu("Chrome"),
                getMessage: this.getMessage.bind(this),
                msgRetryCounterMap: {},
            });
            this.sock = sock;

            this.sock.ev.on("messages.upsert", (m) => this.handleMessages(m));

            // Track delivery status of our own outgoing messages (PENDING →
            // SERVER_ACK → DELIVERY_ACK). A status stuck in PENDING for a long
            // time means WhatsApp's server has not confirmed the send.
            this.sock.ev.on(
                "messages.update",
                (updates) => {
                    for (const { key, update } of updates) {
                        const newStatus = update.status;
                        if (newStatus === undefined && !update.error) {
                            continue;
                        }
                        logger.info(
                            `[${this.sessionId}] Message ${key.id} (${key.remoteJid}) status -> ${newStatus}${update.error ? ` error=${JSON.stringify(update.error)}` : ""}`
                        );
                    }
                }
            );

            // Populate the contact list from the initial history sync. This
            // feeds statusJidList for WhatsApp Status distribution.
            this.sock.ev.on("messaging-history.set", ({ chats = [] }) => {
                for (const chat of chats) {
                    if (chat.id && !chat.id.endsWith('@g.us') && !chat.id.endsWith('@newsletter')) {
                        this.trackContact(chat.id);
                    }
                }
                logger.info(
                    `[${this.sessionId}] Contact list updated: ${this.contacts.size} known contacts`
                );
            });

            this.sock.ev.on("connection.update", (update) =>
                this.handleConnectionUpdate(update, sock)
            );

            this.sock.ev.on("creds.update", saveCreds);
        } catch (error) {
            logger.error(
                { error },
                `[${this.sessionId}] Error al inicializar la sesión`
            );
            this.status = "error";
        }
    }

    /**
     * Handles incoming WhatsApp messages, downloads media, and sends them to the webhook.
     * @param {object} m - Baileys message upsert event object.
     * @returns {Promise<void>}
     */
    async handleMessages(m) {
        const msg = m.messages[0];

        // Store all messages in history for potential retries
        this.storeMessageInHistory(msg);

        // Track the conversation counterpart as a known contact (skips groups,
        // newsletters, broadcast/status JIDs and our own messages) so future
        // status updates can distribute the sender key to them.
        if (msg.key?.remoteJid) {
            this.trackContact(msg.key.remoteJid);
        }

        if (!this.webhookUrl) return;

        if (msg.key.fromMe || !msg.message) {
            return;
        }

        logger.info(
            `[${this.sessionId}] Message received from ${msg.key.remoteJid}`
        );
        
        // Identifica el tipo de mensaje
        const messageType = Object.keys(msg.message).find(key => key !== 'messageContextInfo');

        // Construye el payload base del webhook
        // remoteJidAlt: when WhatsApp addresses the chat with a LID (@lid),
        // Baileys pairs the real phone number (PN JID) here. Consumers use it
        // to key the conversation by phone instead of the opaque LID.
        const payload = {
            sessionId: this.sessionId,
            timestamp: new Date().toISOString(),
            message: {
                id: msg.key.id,
                from: msg.key.remoteJid,
                remoteJidAlt: msg.key.remoteJidAlt || null,
                senderName: msg.pushName,
                type: messageType,
                text: null,
                media: null,
                mimetype: null,
                fileName: null,
            },
        };

        try {
            let buffer; // Buffer para almacenar la media descargada

            // Procesa el mensaje según su tipo
            switch (messageType) {
                case 'conversation':
                    payload.message.text = msg.message.conversation;
                    break;
                
                case 'extendedTextMessage':
                    payload.message.text = msg.message.extendedTextMessage.text;
                    break;
                
                case 'imageMessage':
                    payload.message.text = msg.message.imageMessage.caption;
                    payload.message.mimetype = msg.message.imageMessage.mimetype;
                    buffer = await downloadMediaMessage(msg, 'buffer');
                    payload.message.media = buffer.toString('base64');
                    break;
                
                case 'videoMessage':
                    payload.message.text = msg.message.videoMessage.caption;
                    payload.message.mimetype = msg.message.videoMessage.mimetype;
                    buffer = await downloadMediaMessage(msg, 'buffer');
                    payload.message.media = buffer.toString('base64');
                    break;
                
                case 'audioMessage':
                    payload.message.mimetype = msg.message.audioMessage.mimetype;
                    buffer = await downloadMediaMessage(msg, 'buffer');
                    payload.message.media = buffer.toString('base64');
                    break;

                case 'documentMessage':
                    payload.message.mimetype = msg.message.documentMessage.mimetype;
                    payload.message.fileName = msg.message.documentMessage.fileName;
                    buffer = await downloadMediaMessage(msg, 'buffer');
                    payload.message.media = buffer.toString('base64');
                    break;

                case 'stickerMessage':
                    payload.message.mimetype = msg.message.stickerMessage.mimetype;
                    buffer = await downloadMediaMessage(msg, 'buffer');
                    payload.message.media = buffer.toString('base64');
                    break;
                
                default:
                    logger.warn(`[${this.sessionId}] Unhandled message type for download: ${messageType}`);
                    payload.message.type = 'unsupported';
            }

            // Envía el payload completo al webhook
            await fetch(this.webhookUrl, {
                method: "POST",
                body: JSON.stringify(payload),
                headers: { "Content-Type": "application/json" },
            });
            logger.info(
                `[${this.sessionId}] Webhook sent to ${this.webhookUrl} (Type: ${messageType})`
            );

        } catch (error) {
            logger.error(
                { error },
                `[${this.sessionId}] Error processing message or sending webhook`
            );
        }
    }

    /**
     * Handles connection updates, manages QR code, reconnection logic, and session cleanup.
     * @param {object} update - Baileys connection update event object.
     * @param {object} [sock] - The socket that emitted this event.
     */
    handleConnectionUpdate(update, sock = this.sock) {
        // A socket that has already been superseded (init() ran again after a
        // retry) must not drive this session's state: its late "loggedOut" would
        // delete the credentials the CURRENT socket is using.
        if (sock !== this.sock) {
            logger.debug(
                `[${this.sessionId}] Ignoring connection.update from a superseded socket`
            );
            return;
        }

        const { connection, lastDisconnect, qr } = update;
        this.status = connection || this.status;
        if (qr) this.qr = qr;

        logger.info(
            `[${this.sessionId}] Connection update: ${this.status}`
        );

        if (connection === "close") {
            // Enhanced error logging
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const errorMessage = lastDisconnect?.error?.message || 'No error message';
            const fullError = JSON.stringify(lastDisconnect?.error || {}, null, 2);
            
            logger.warn(
                `[${this.sessionId}] Connection closed, statusCode: ${statusCode}, error: ${errorMessage}`
            );
            // Compact single line — the reason must be visible at warn level.
            // The full object is only dumped at debug (it can be megabytes).
            logger.warn(
                `[${this.sessionId}] Disconnect detail — ${this._disconnectDetail(
                    lastDisconnect?.error,
                    statusCode
                )}`
            );
            logger.debug(
                `[${this.sessionId}] Full disconnect error: ${fullError}`
            );

            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            
            logger.warn(
                `[${this.sessionId}] shouldReconnect: ${shouldReconnect}`
            );

            if (!shouldReconnect) {
                // 401 loggedOut — pre-existing logout/cleanup path, unchanged.
                logger.warn(
                    `[${this.sessionId}] Session permanently closed (logout). Cleaning files...`
                );
                this.cleanup(sock);
                return;
            }

            const classification = this._classifyDisconnect(
                lastDisconnect?.error,
                statusCode
            );

            if (classification.permanent) {
                // Credentials were rejected by the server (e.g. 500 "Connection
                // Failure"). Retrying with the same creds can never succeed, so
                // park the session and wait for a human re-pair via POST /repair.
                this.status = "needs_repair";
                this.repairReason = classification.reason;
                this.failedAt = Date.now();

                const discarded = this.messageQueue.length;
                // Clear IN PLACE. Reassigning a fresh array would strand an
                // in-flight processMessageQueue() on the old one, whose error
                // path does `unshift(job)` — resurrecting a stale job.
                this.messageQueue.length = 0;
                if (discarded > 0) {
                    logger.warn(
                        `[${this.sessionId}] Discarded ${discarded} queued message(s) — the session cannot deliver them.`
                    );
                }

                logger.error(
                    `[${this.sessionId}] Permanent disconnect (${classification.reason}). Retries stopped — call POST /api/sessions/${this.sessionId}/repair to re-pair.`
                );

                // Operator-visible signal. Non-fatal by contract: the email is
                // fire-and-forget, deduplicated and never blocks or throws into
                // the disconnect path.
                this._raiseNeedsRepairAlert(classification.reason);
                return;
            }

            // Transient (e.g. "Stream Errored (ack)" 500, 408/428/503/515) —
            // keep the existing retry behaviour unchanged.
            this.startReconnecting();
        } else if (connection === "open") {
            logger.info(
                `[${this.sessionId}] Connection established successfully!`
            );
            this.retryCount = 0;
            this.failedAt = null;
            this.repairReason = null;
            // Re-arm the needs_repair alert for a future park.
            this._lastNeedsRepairAlertAt = 0;
            this.qr = null;
            this.processMessageQueue();
        }
    }

    /**
     * Decide whether a disconnect is permanent (credentials rejected — needs
     * human re-pairing) or transient (retry may succeed).
     *
     * Evidence from production:
     *  - statusCode 500 + error.message "Stream Errored (ack)"  → TRANSIENT
     *    (recovered successfully every ~50 minutes, do not regress this).
     *  - statusCode 500 + error.message "Connection Failure"    → PERMANENT
     *    (CB:failure, server rejected the login payload; never reconnected).
     *  - 401 loggedOut / 403 forbidden / 411 multideviceMismatch → PERMANENT.
     *
     * @param {object} error - lastDisconnect.error
     * @param {number|undefined} statusCode - error.output.statusCode
     * @returns {{permanent: boolean, reason: string}}
     * @private
     */
    _classifyDisconnect(error, statusCode) {
        const message = error?.message || "unknown";
        const data = error?.data || {};
        const detail = [
            `statusCode=${statusCode ?? "none"}`,
            `error="${message}"`,
            data.reason ? `reason="${data.reason}"` : null,
            data.message ? `data.message="${data.message}"` : null,
            data.location ? `location="${data.location}"` : null,
        ]
            .filter(Boolean)
            .join(", ");

        if (statusCode === 401 || statusCode === 403 || statusCode === 411) {
            return { permanent: true, reason: `http_${statusCode} (${message})` };
        }

        if (statusCode === 500 && message === "Connection Failure") {
            return { permanent: true, reason: `connection_failure (${detail})` };
        }

        return { permanent: false, reason: detail };
    }

    /**
     * Build a COMPACT one-line description of a disconnect error for logging.
     * Never include the full error object — it contains key material.
     * @param {object} error - lastDisconnect.error
     * @param {number|undefined} statusCode
     * @returns {string}
     * @private
     */
    _disconnectDetail(error, statusCode) {
        const data = error?.data || {};
        const parts = {
            statusCode: statusCode ?? null,
            message: error?.message ?? null,
            reason: data.reason ?? null,
            dataMessage: data.message ?? null,
            location: data.location ?? null,
            payloadMessage: error?.output?.payload?.message ?? null,
        };

        return Object.entries(parts)
            .filter(([, value]) => value !== null && value !== undefined)
            .map(([key, value]) => `${key}=${value}`)
            .join(" | ");
    }

    /**
     * Raise an operator alert when this session parks in needs_repair.
     *
     * Reuses src/utils/notification.js (nodemailer) instead of a second mailer.
     * Contract:
     *  - Only sends when the SMTP env is configured; otherwise warns ONCE per
     *    process that alerting is disabled and returns.
     *  - Deduplicated per session: a park produces one alert even if the
     *    disconnect handler runs repeatedly (WA_ALERT_DEDUPE_MS, default 1h).
     *  - Never throws and never blocks the disconnect path — the send is
     *    fire-and-forget with its own catch.
     *
     * @param {string} reason - classification.reason from _classifyDisconnect
     * @returns {void}
     * @private
     */
    _raiseNeedsRepairAlert(reason) {
        try {
            const configured = Boolean(
                process.env.SMTP_USER && process.env.EMAIL_NOTIFY_TO
            );

            if (!configured) {
                if (!alertingDisabledWarned) {
                    alertingDisabledWarned = true;
                    logger.warn(
                        "Email alerting is disabled — SMTP_USER and EMAIL_NOTIFY_TO are not both set. " +
                            "A session parking in needs_repair will only be logged."
                    );
                }
                return;
            }

            const dedupeMs = (() => {
                const parsed = parseInt(
                    process.env.WA_ALERT_DEDUPE_MS || "3600000",
                    10
                );
                return Number.isFinite(parsed) && parsed >= 0
                    ? parsed
                    : 3600000;
            })();

            const now = Date.now();
            if (now - this._lastNeedsRepairAlertAt < dedupeMs) {
                logger.debug(
                    `[${this.sessionId}] Skipping duplicate needs_repair alert (dedupe window ${dedupeMs}ms)`
                );
                return;
            }
            this._lastNeedsRepairAlertAt = now;

            const body = `
                <p>La sesión de WhatsApp <strong>${escapeHtml(this.sessionId)}</strong> se ha detenido de forma permanente.</p>
                <p><strong>Motivo:</strong> ${escapeHtml(reason)}</p>
                <p>Los reintentos automáticos están detenidos. Se requiere un nuevo emparejamiento manual:</p>
                <pre>curl -X POST "\${API_BASE_URL:-http://127.0.0.1:3000}/api/sessions/${escapeHtml(this.sessionId)}/repair" -H "X-API-Key: \$API_KEY"</pre>
            `;

            // Fire-and-forget: sendEmailAlert() already catches transport
            // errors, this catch covers anything else (e.g. sync throw).
            Promise.resolve(
                sendEmailAlert(
                    `Sesión ${this.sessionId} requiere re-emparejamiento (needs_repair)`,
                    body
                )
            ).catch((error) => {
                logger.error(
                    { error },
                    `[${this.sessionId}] Could not deliver the needs_repair email alert`
                );
            });
        } catch (error) {
            logger.error(
                { error },
                `[${this.sessionId}] Could not raise the needs_repair alert`
            );
        }
    }

    /**
     * Starts the reconnection process with exponential backoff and jitter.
     */
    startReconnecting() {
        this.retryCount++;

        if (this.retryCount > this.maxRetry) {
            logger.error(
                `[${this.sessionId}] Maximum number of retries reached (${this.maxRetry}). Aborting.`
            );
            this.status = "max_retries_reached";
            this.failedAt = Date.now();
            return;
        }

        const baseDelay = 5000;
        const exponentialDelay = baseDelay * Math.pow(2, this.retryCount - 1);
        const jitter = Math.random() * 2000;
        const totalDelay = Math.min(exponentialDelay + jitter, 300000);

        logger.info(
            `[${this.sessionId}] Retrying connection... Attempt #${
                this.retryCount
            }. Waiting ${Math.round(totalDelay / 1000)} seconds.`
        );

        // The session may reach needs_repair (permanent close) before this
        // timer fires. Re-initialising with credentials WhatsApp already
        // rejected would only burn a retry, so bail out instead.
        setTimeout(() => {
            if (this.status === "needs_repair") {
                logger.debug(
                    `[${this.sessionId}] Skipping scheduled reconnect — the session needs re-pairing.`
                );
                return;
            }
            this.init();
        }, totalDelay);
    }

    /**
     * Sends a WhatsApp text message. If not connected, queues the message.
     * @param {string} number - Recipient's phone number (with country code).
     * @param {string} message - Text message to send.
     * @returns {Promise<object>} Result object indicating success or queue status.
     */
    async sendMessage(number, message) {
        logger.info(
            `[${this.sessionId}] Request to send message. Current status: "${this.status}"`
        );

        // A session whose credentials were rejected can never deliver. Do NOT
        // queue (that silently swallowed messages and made callers believe the
        // send succeeded) — report the terminal state instead.
        if (this.status === "needs_repair") {
            logger.warn(
                `[${this.sessionId}] Refusing to queue message for ${number} — session needs re-pairing (${this.repairReason || "unknown reason"}).`
            );
            return {
                success: false,
                status: "needs_repair",
                needsRepair: true,
                message:
                    "La sesión requiere un nuevo emparejamiento (POST /repair). El mensaje no fue enviado.",
            };
        }

        if (this.status !== "open" || this.isProcessingQueue) {
            // Enforce the queue cap: drop the OLDEST entry so a long outage (or
            // a flood) cannot grow memory without bound. Exactly one entry is
            // pushed per call, so a single drop is all that is ever needed —
            // an `if` cannot spin, a `while` can (e.g. with a negative cap).
            if (this.messageQueue.length >= this.maxQueueSize) {
                this.messageQueue.shift();
                logger.warn(
                    `[${this.sessionId}] Message queue reached the cap (${this.maxQueueSize}). Dropped the oldest message.`
                );
            }

            this.messageQueue.push({ number, message });

            const reason = this.isProcessingQueue
                ? "Queue in process"
                : "Connection not available";

            logger.warn(
                `[${this.sessionId}] Message for ${number} queued. Reason: ${reason}. Pending: ${this.messageQueue.length}`
            );

            return {
                success: true,
                status: "queued",
                message: "El mensaje ha sido encolado y se enviará en orden.",
            };
        }

        return this._performSendMessage(number, message);
    }

    /**
     * Sends an image message. If not connected, throws an error.
     * @param {string} recipient - Recipient's phone number (with country code) or JID.
     * @param {string} filePath - The local path to the image file.
     * @param {string} [caption=""] - Optional caption for the image.
     * @returns {Promise<object>} A promise that resolves with the Baileys message object.
     * @throws {Error} If the session is not 'open' or rate limits are exceeded.
     */
    async sendImage(recipient, filePath, caption = "") {
        logger.info(
            `[${this.sessionId}] Request to send image to ${recipient}. Status: "${this.status}"`
        );
        if (this.status !== "open") {
            throw new Error(
                "The WhatsApp session is not open for sending images."
            );
        }

        // Check rate limits before sending
        await this.checkRateLimits();

        const jid = recipient.includes("@")
            ? recipient
            : `${recipient}@s.whatsapp.net`;

        const message = {
            image: { url: filePath },
            caption: caption,
        };

        const result = await this.sock.sendMessage(jid, message);
        
        // Store sent message in history
        if (result) {
            this.storeMessageInHistory(result);
        }
        
        return result;
    }

    /**
     * Sends a WhatsApp Status (story) update to all contacts.
     * Uses the status@broadcast JID — Baileys v7 supports it natively.
     * @param {string} text - The status text (caption for media statuses).
     * @param {string} [backgroundColor='#128C7E'] - Background color (hex) for text statuses.
     * @param {string|null} [mediaPath=null] - Optional local path to an image/video file.
     * @param {string} [mediaType='image'] - 'image' or 'video'.
     * @returns {Promise<object>} The Baileys message object.
     * @throws {Error} If the session is not 'open'.
     */
    async sendStatus(text, backgroundColor = "#128C7E", mediaPath = null, mediaType = "image", externalJidList = null) {
        logger.info(
            `[${this.sessionId}] Request to update WhatsApp status. Status: "${this.status}". Known contacts: ${this.contacts.size}`
        );
        if (this.status !== "open") {
            throw new Error(
                "The WhatsApp session is not open for updating status."
            );
        }

        // Check rate limits before sending
        await this.checkRateLimits();

        let message;
        let sendOptions = {};
        if (mediaPath) {
            // Media status (image/video) — caption is the text
            message = {
                [mediaType]: { url: mediaPath },
                caption: text || "",
            };
        } else {
            // Text status with background color. Baileys takes backgroundColor
            // via the OPTIONS argument (third param of sendMessage) —
            // assertColor() converts the hex string into the ARGB int the
            // protocol needs (extContent.backgroundArgb). Passing it inside
            // the message body is silently ignored, which is why text
            // statuses were stuck in PENDING / invisible to contacts.
            message = { text: text };
            sendOptions = {
                backgroundColor: backgroundColor,
                font: 0,
            };
        }

        // statusJidList + broadcast: per Baileys docs (baileys.wiki/features/
        // broadcasts-stories) BOTH are required when publishing to
        // status@broadcast — statusJidList determines which contact devices
        // receive the status sender key, and broadcast: true enables broadcast
        // mode. Without them the status is accepted by the server but never
        // appears for contacts.
        // Priority: caller-provided list (from the app's database) first,
        // fallback to the session-tracked contacts.
        let jidList = Array.isArray(externalJidList) ? externalJidList : [];
        if (jidList.length === 0) {
            jidList = [...this.contacts];
        }

        // statusJidList accepts PN JIDs (@s.whatsapp.net). Baileys resolves
        // PN→LID internally via getUSyncDevices (withLIDProtocol) when the
        // message is relayed — a manual pre-resolution here only doubles the
        // USync work and times out on large lists. Pass the PN list directly.
        sendOptions.broadcast = true;
        if (jidList.length > 0) {
            sendOptions.statusJidList = jidList;
        }
        logger.info(
            `[${this.sessionId}] Status sender key distributing to ${jidList.length} contact JID(s) ` +
                `(sample: ${jidList.slice(0, 3).join(", ")})`
        );

        const result = await this.sock.sendMessage(
            "status@broadcast",
            message,
            sendOptions
        );

        // Store sent message in history
        if (result) {
            this.storeMessageInHistory(result);
        }

        return result;
    }

    /**
     * Track a JID as a known contact for status distribution. Skips groups,
     * newsletters, broadcast/status JIDs and our own JID.
     * @param {string} jid - The JID to track.
     * @returns {void}
     */
    trackContact(jid) {
        if (!jid || typeof jid !== "string") {
            return;
        }
        if (
            jid.endsWith("@g.us") ||
            jid.endsWith("@newsletter") ||
            jid === "status@broadcast"
        ) {
            return;
        }
        // Strip the device suffix (e.g. :20) — status distribution targets the
        // bare user JID.
        const bare = jid.split(":")[0];
        if (bare && !this.contacts.has(bare)) {
            this.contacts.add(bare);
            if (this.contacts.size > this.maxContacts) {
                // Evict the oldest entry (first inserted).
                this.contacts.delete(this.contacts.values().next().value);
            }
        }
    }

    /**
     * Sends a document message. If not connected, throws an error.
     * @param {string} recipient - Recipient's phone number (with country code) or JID.
     * @param {string} filePath - The local path to the document file.
     * @param {string} [fileName='document'] - Optional file name for the document.
     * @param {string} [mimetype='application/octet-stream'] - Optional MIME type for the document.
     * @param {string} [caption=''] - Optional caption/message for the document.
     * @returns {Promise<object>} A promise that resolves with the Baileys message object.
     * @throws {Error} If the session is not 'open' or rate limits are exceeded.
     */
    async sendDocument(recipient, filePath, fileName, mimetype = 'application/octet-stream', caption = '') {
        logger.info(`[${this.sessionId}] Request to send document to ${recipient}. Status: "${this.status}"`);
        if (this.status !== "open") {
            throw new Error("The WhatsApp session is not open for sending documents.");
        }

        // Check rate limits before sending
        await this.checkRateLimits();

        const jid = recipient.includes("@")
            ? recipient
            : `${recipient}@s.whatsapp.net`;
        
        const message = {
            document: { url: filePath },
            mimetype: mimetype, 
            fileName: fileName || 'document'
        };

        // Add caption if provided
        if (caption && caption.trim()) {
            message.caption = caption;
        }

        const result = await this.sock.sendMessage(jid, message);
        
        // Store sent message in history
        if (result) {
            this.storeMessageInHistory(result);
        }
        
        return result;
    }

    /**
     * Actually sends a WhatsApp text message using the socket.
     * @param {string} number - Recipient's phone number or JID.
     * @param {string} message - Text message to send.
     * @returns {Promise<object>} Baileys sendMessage result.
     * @private
     */
    async _performSendMessage(number, message) {
        // Check rate limits before sending
        await this.checkRateLimits();

        const jid = number.includes("@") ? number : `${number}@s.whatsapp.net`;
        const result = await this.sock.sendMessage(jid, { text: message });
        
        // Store sent message in history
        if (result) {
            this.storeMessageInHistory(result);
        }
        
        return result;
    }

    /**
     * Processes the message queue, sending messages in order when connected.
     * @returns {Promise<void>}
     */
    async processMessageQueue() {
        if (this.isProcessingQueue || this.messageQueue.length === 0) {
            return;
        }

        this.isProcessingQueue = true;

        logger.info(
            `[${this.sessionId}] Starting queue processing. Pending messages: ${this.messageQueue.length}`
        );

        while (this.messageQueue.length > 0) {
            const job = this.messageQueue.shift();
            try {
                // Check rate limits before sending queued message
                await this.checkRateLimits();
                await this._performSendMessage(job.number, job.message);
                logger.info(
                    `[${this.sessionId}] Queued message sent to ${job.number}. Pending: ${this.messageQueue.length}`
                );
            } catch (error) {
                if (error.message.includes('rate limit')) {
                    logger.warn(
                        `[${this.sessionId}] Rate limit hit while processing queue. Stopping queue processing.`
                    );
                    // Re-queue the message at the front
                    this.messageQueue.unshift(job);
                    break;
                } else {
                    logger.error(
                        { error },
                        `[${this.sessionId}] Error sending queued message to ${job.number}. It will be re-queued.`
                    );
                    // Re-queue the message at the front for retry
                    this.messageQueue.unshift(job);
                    break;
                }
            }
        }

        this.isProcessingQueue = false;
        logger.info(`[${this.sessionId}] Queue processing finished.`);
    }

    /**
     * Cleans up session files and removes the session from SessionManager.
     * @param {object} [sock] - The socket requesting cleanup.
     * @returns {Promise<void>}
     */
    async cleanup(sock = this.sock) {
        // Defensive: only the socket that is still current may tear the session
        // down. Deleting authPath here wipes the pairing for the whole session.
        if (sock && this.sock !== sock) {
            logger.warn(
                `[${this.sessionId}] Skipping cleanup — the socket that failed has been superseded`
            );
            return;
        }

        this.status = "close";
        try {
            await fs.rm(this.authPath, { recursive: true, force: true });
            SessionManager.sessions.delete(this.sessionId);
            logger.info(
                `[${this.sessionId}] Session files deleted successfully.`
            );
        } catch (error) {
            logger.error(
                { error },
                `[${this.sessionId}] Error cleaning session folder`
            );
        }
    }

    /**
     * Logs out from WhatsApp and closes the socket.
     * @returns {Promise<void>}
     */
    async logout() {
        if (this.sock) {
            await this.sock.logout();
        }
    }
}

export default WhatsappSession;