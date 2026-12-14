import multer from "multer";
import { Router } from "express";
import SessionController from "../controllers/session.controller.js";
import { requireScope } from "../middleware/scope.js";

const upload = multer({ dest: "uploads/" });
const router = Router();

/**
 * @swagger
 * tags:
 *   - name: Sessions
 *     description: Session lifecycle management
 */

/**
 * @swagger
 * /api/sessions:
 *   get:
 *     summary: List all WhatsApp sessions (active + on-disk)
 *     tags: [Sessions]
 *     responses:
 *       '200':
 *         description: List of sessions retrieved successfully.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 sessions:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       sessionId:
 *                         type: string
 *                       status:
 *                         type: string
 *                       createdAt:
 *                         type: string
 *                         nullable: true
 *                       hasWebhook:
 *                         type: boolean
 *                       inMemory:
 *                         type: boolean
 *                 total:
 *                   type: integer
 */
router.get("/", SessionController.listSessions);

/**
 * @swagger
 * /api/sessions/start:
 *   post:
 *     summary: Start a new WhatsApp session
 *     tags: [Sessions]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - sessionId
 *             properties:
 *               sessionId:
 *                 type: string
 *                 description: Unique identifier for the session.
 *                 example: "store-1"
 *               webhook:
 *                 type: string
 *                 description: Optional URL to receive message notifications.
 *                 example: "https://webhook.site/..."
 *     responses:
 *       '200':
 *         description: Session started successfully.
 */
router.post("/start", SessionController.start);

/**
 * @swagger
 * /api/sessions/{sessionId}/qr:
 *   get:
 *     summary: Get the QR code for a session
 *     tags: [Sessions]
 *     parameters:
 *       - in: path
 *         name: sessionId
 *         required: true
 *         schema:
 *           type: string
 *         description: The session ID.
 *     responses:
 *       '200':
 *         description: QR code string or null if already connected.
 *       '404':
 *         description: Session not found.
 */
router.get("/:sessionId/qr", requireScope, SessionController.getQrCode);

/**
 * @swagger
 * /api/sessions/{sessionId}/repair:
 *   post:
 *     summary: Re-pair a session whose credentials were permanently rejected
 *     description: >
 *       Archives the rejected credential folder to
 *       `sessions/<sessionId>.rejected-<timestamp>-<rand>` (never deleted),
 *       recreates an empty session directory preserving the webhookUrl, and
 *       restarts pairing so a fresh QR code is emitted. Use this when the status
 *       endpoint reports `needs_repair: true`. GET /qr stays non-destructive and
 *       never performs this. The session must be in `needs_repair`; pass
 *       `?force=1` (or `force: true` in the body) to re-pair a live session.
 *     tags: [Sessions]
 *     parameters:
 *       - in: path
 *         name: sessionId
 *         required: true
 *         schema:
 *           type: string
 *         description: The session ID.
 *       - in: query
 *         name: force
 *         required: false
 *         schema:
 *           type: string
 *           enum: ["1", "true"]
 *         description: Re-pair even when the session is not in `needs_repair`.
 *     responses:
 *       '200':
 *         description: >
 *           Pairing restarted; `qr` holds the new pairing code when ready.
 *           Also returned with `success: false` when the session is not in
 *           `needs_repair` and `force` was not passed.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 sessionId:
 *                   type: string
 *                 status:
 *                   type: string
 *                   example: "connecting"
 *                 qr:
 *                   type: string
 *                   nullable: true
 *                 message:
 *                   type: string
 *       '400':
 *         description: Invalid session id.
 *       '404':
 *         description: Session not found.
 *       '500':
 *         description: Error repairing the session.
 */
router.post("/:sessionId/repair", requireScope, SessionController.repair);

/**
 * @swagger
 * /api/sessions/{sessionId}/status:
 *   get:
 *     summary: Get the status of a specific session
 *     tags: [Sessions]
 *     parameters:
 *       - in: path
 *         name: sessionId
 *         required: true
 *         schema:
 *           type: string
 *         description: The session ID.
 *     responses:
 *       '200':
 *         description: Session status.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 status:
 *                   type: string
 *                   example: "open"
 *                 qr:
 *                   type: string
 *                   description: QR code string if the session needs to be scanned.
 *       '404':
 *         description: Sesión no encontrada.
 */
router.get("/:sessionId/status", requireScope, SessionController.getStatus);

/**
 * @swagger
 * /api/sessions/{sessionId}/send-message:
 *   post:
 *     summary: Send a text message
 *     tags: [Sessions]
 *     parameters:
 *       - in: path
 *         name: sessionId
 *         required: true
 *         schema:
 *           type: string
 *         description: El ID de la sesión.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - number
 *               - message
 *             properties:
 *               number:
 *                 type: string
 *                 description: "Recipient's phone number (e.g: 573001234567)."
 *               message:
 *                 type: string
 *                 description: The text message to send.
 *     responses:
 *       '200':
 *         description: Message sent successfully.
 *       '404':
 *         description: Sesión no encontrada.
 *       '503':
 *         description: The session is not open or ready to send messages.
 */
router.post("/:sessionId/send-message", requireScope, SessionController.sendMessage);

/**
 * @swagger
 * /api/sessions/{sessionId}/update-status:
 *   post:
 *     summary: Update the WhatsApp Status (story) for a session
 *     tags: [Sessions]
 *     parameters:
 *       - in: path
 *         name: sessionId
 *         required: true
 *         schema:
 *           type: string
 *         description: The session ID.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - text
 *             properties:
 *               text:
 *                 type: string
 *                 description: The status text to publish.
 *               backgroundColor:
 *                 type: string
 *                 description: Optional hex background color (default #128C7E).
 *     responses:
 *       '200':
 *         description: Status updated successfully.
 *       '400':
 *         description: Missing required parameters.
 *       '404':
 *         description: Session not found.
 *       '503':
 *         description: The session is not open.
 */
router.post("/:sessionId/update-status", requireScope, upload.single("media"), SessionController.updateStatus);

/**
 * @swagger
 * /api/sessions/{sessionId}/send-message:
 *   post:
 *     summary: Send a text message
 *     tags: [Sessions]
 *     parameters:
 *       - in: path
 *         name: sessionId
 *         required: true
 *         schema:
 *           type: string
 *         description: The session ID.
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required:
 *               - number
 *               - image
 *             properties:
 *               number:
 *                 type: string
 *                 description: "Recipient's phone number."
 *               caption:
 *                 type: string
 *                 description: "Optional text accompanying the image."
 *               image:
 *                 type: string
 *                 format: binary
 *                 description: "The image file to send."
 *     responses:
 *       '200':
 *         description: Image sent successfully.
 *       '400':
 *         description: Missing required parameters.
 *       '404':
 *         description: Session not found.
 */
router.post(
    "/:sessionId/send-image",
    requireScope,
    upload.single("image"),
    SessionController.sendImage
);

/**
 * @swagger
 * /api/sessions/{sessionId}/send-document:
 *   post:
 *     summary: Send a message with a document (PDF, etc.)
 *     tags: [Sessions]
 *     parameters:
 *       - in: path
 *         name: sessionId
 *         required: true
 *         schema:
 *           type: string
 *         description: The session ID.
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required:
 *               - number
 *               - document
 *             properties:
 *               number:
 *                 type: string
 *                 description: "Recipient's phone number."
 *               caption:
 *                 type: string
 *                 description: "Optional text message accompanying the document."
 *               document:
 *                 type: string
 *                 format: binary
 *                 description: "The document file to send."
 *     responses:
 *       '200':
 *         description: Document sent successfully.
 *       '400':
 *         description: Missing required parameters.
 *       '404':
 *         description: Session not found.
 */
router.post(
    "/:sessionId/send-document",
    requireScope,
    upload.single("document"),
    SessionController.sendDocument
);

/**
 * @swagger
 * /api/sessions/{sessionId}/end:
 *   delete:
 *     summary: Close a session and delete its data
 *     tags: [Sessions]
 *     parameters:
 *       - in: path
 *         name: sessionId
 *         required: true
 *         schema:
 *           type: string
 *         description: The session ID to close.
 *     responses:
 *       '200':
 *         description: Session closed successfully.
 *       '404':
 *         description: Session not found.
 */
router.delete("/:sessionId/end", requireScope, SessionController.end);

/**
 * @swagger
 * /api/sessions/{sessionId}/rate-limit-status:
 *   get:
 *     summary: Get the rate limit status for a session
 *     tags: [Sessions]
 *     parameters:
 *       - in: path
 *         name: sessionId
 *         required: true
 *         schema:
 *           type: string
 *         description: The session ID.
 *     responses:
 *       '200':
 *         description: Rate limit status retrieved successfully.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 sessionId:
 *                   type: string
 *                 rateLimits:
 *                   type: object
 *                   properties:
 *                     hourly:
 *                       type: object
 *                       properties:
 *                         used:
 *                           type: integer
 *                         limit:
 *                           type: integer
 *                         remaining:
 *                           type: integer
 *                         resetTime:
 *                           type: string
 *                     daily:
 *                       type: object
 *                       properties:
 *                         used:
 *                           type: integer
 *                         limit:
 *                           type: integer
 *                         remaining:
 *                           type: integer
 *                         resetTime:
 *                           type: string
 *                     delayBetweenMessages:
 *                       type: integer
 *       '404':
 *         description: Session not found.
 */
router.get("/:sessionId/rate-limit-status", requireScope, SessionController.getRateLimitStatus);

/**
 * @swagger
 * /api/sessions/{sessionId}/resolve-lid/{lid}:
 *   get:
 *     summary: Resolve a WhatsApp LID to a phone number
 *     description: >
 *       Looks up the phone number that corresponds to a given LID (opaque 14-16 digit
 *       WhatsApp internal identifier). Tries the in-memory Baileys signal repository
 *       first, then falls back to the on-disk mapping files. Returns 200 even when the
 *       LID is unknown — check the `resolved` field.
 *     tags: [Sessions]
 *     parameters:
 *       - in: path
 *         name: sessionId
 *         required: true
 *         schema:
 *           type: string
 *         description: The session ID.
 *       - in: path
 *         name: lid
 *         required: true
 *         schema:
 *           type: string
 *         description: The numeric LID (at least 10 digits).
 *         example: "85895168413780"
 *     responses:
 *       '200':
 *         description: LID resolution result. `resolved` is false when no mapping was found.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 sessionId:
 *                   type: string
 *                 lid:
 *                   type: string
 *                   description: Normalised LID (digits only).
 *                 phoneNumber:
 *                   type: string
 *                   nullable: true
 *                   description: Resolved phone number (digits only), or null if not found.
 *                   example: "60107750600"
 *                 resolved:
 *                   type: boolean
 *                   description: True only when a phone number was found.
 *                 source:
 *                   type: string
 *                   nullable: true
 *                   enum:
 *                     - signalRepository
 *                     - file
 *                   description: Which lookup source produced the result, or null if unresolved.
 *       '400':
 *         description: Invalid LID — must be numeric and at least 10 digits.
 *       '404':
 *         description: Session not found.
 */
router.get("/:sessionId/resolve-lid/:lid", requireScope, SessionController.resolveLid);

export default router;
