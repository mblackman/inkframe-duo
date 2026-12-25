import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync, unlinkSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { loadAppConfig, resolveTargetDeviceIds, type AppConfig } from "./config";
import { AppDatabase, getDb } from "./db";
import { renderHybridNote, renderWelcomeFrame, type DitherAlgorithm } from "./palette";

const VALID_DITHER_ALGORITHMS = new Set<DitherAlgorithm>([
  "floyd",
  "atkinson",
  "bayer",
  "nearest",
]);

const FRAME_CACHE_CONTROL = "no-store, no-cache, must-revalidate";

export interface AuditLogEntry {
  ts: string;
  event: "frame.poll" | "note.create" | "note.resend" | "note.delete";
  [key: string]: unknown;
}

export interface ServerOptions {
  log?: (entry: AuditLogEntry) => void;
}

function getClientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  return "direct";
}

export function cleanEtag(etag?: string | null): string {
  if (!etag) return "";
  let clean = etag.trim();
  if (clean.startsWith("W/")) clean = clean.substring(2);
  if (clean.startsWith('"') && clean.endsWith('"')) {
    clean = clean.substring(1, clean.length - 1);
  }
  return clean;
}

export function matchesIfNoneMatch(headerValue: string | null, activeEtag: string): boolean {
  if (!headerValue) return false;
  const trimmed = headerValue.trim();
  if (!trimmed) return false;
  if (trimmed === "*") return true;
  const target = cleanEtag(activeEtag);
  return trimmed
    .split(",")
    .map((part) => cleanEtag(part))
    .some((candidate) => candidate.length > 0 && candidate === target);
}

function parseFiniteHeaderNumber(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

const RASTER_IMAGE_DATA_URL_PREFIX_RE =
  /^data:image\/(png|jpeg|jpg|webp|gif|bmp|avif);base64,/i;

function isValidImageDataUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  const match = RASTER_IMAGE_DATA_URL_PREFIX_RE.exec(trimmed);
  if (!match) return false;
  return trimmed.length > match[0].length;
}

function parsePositiveFiniteNumber(value: unknown, fallback: number): number | null {
  if (value === undefined) return fallback;
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !value.trim()) return null;
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

async function parseOptionalJsonObject(
  req: Request
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false }> {
  const rawText = await req.text().catch(() => "");
  if (!rawText.trim()) {
    return { ok: true, body: {} };
  }
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false };
    }
    return { ok: true, body: parsed as Record<string, unknown> };
  } catch {
    return { ok: false };
  }
}

function requirePin(
  req: Request,
  webPin: string | undefined,
  corsHeaders: Record<string, string>
): Response | null {
  if (!webPin) return null;
  const pin = req.headers.get("x-pin");
  if (pin !== webPin) {
    return Response.json(
      { error: "Invalid or missing PIN" },
      { status: 401, headers: corsHeaders }
    );
  }
  return null;
}

export function createServer(
  customConfig?: AppConfig,
  customDb?: AppDatabase,
  options?: ServerOptions
) {
  const config = customConfig || loadAppConfig();
  const db = customDb || getDb();
  const emitLog =
    options?.log ??
    (!customDb
      ? (entry: AuditLogEntry) => {
          console.log(`[inkframe] ${JSON.stringify(entry)}`);
        }
      : () => {});

  const audit = (event: AuditLogEntry["event"], data: Record<string, unknown>) => {
    emitLog({
      ts: new Date().toISOString(),
      event,
      ...data,
    });
  };

  // Ensure configured devices are seeded into database
  db.syncDevices(config.devices);

  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    port: config.port,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);

      // CORS headers for local dev / cross-origin preview
      const corsHeaders = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, If-None-Match, X-Battery-Percentage, X-Battery-Voltage, X-Ambient-Temperature, X-Ambient-Humidity, X-Temperature, X-Humidity, X-Firmware-Version, X-Sleep-Duration, X-Pin",
      };

      if (req.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders });
      }

      // -----------------------------------------------------------------------
      // 0. Healthcheck
      // -----------------------------------------------------------------------
      if (url.pathname === "/api/health") {
        const devices = db.getAllDevices();
        return Response.json(
          {
            status: "ok",
            time: new Date().toISOString(),
            devicesCount: devices.length,
            configuredDevices: config.devices.map((d) => d.id),
          },
          { headers: corsHeaders }
        );
      }

      // -----------------------------------------------------------------------
      // 1. ESP32-PhotoFrame Polling Endpoint: GET/HEAD /api/frame/:deviceId
      // -----------------------------------------------------------------------
      if ((req.method === "GET" || req.method === "HEAD") && url.pathname.startsWith("/api/frame/")) {
        const isHead = req.method === "HEAD";
        const rawDeviceId = url.pathname.replace("/api/frame/", "").trim();
        let deviceId: string;
        try {
          deviceId = decodeURIComponent(rawDeviceId);
        } catch {
          return new Response(isHead ? null : "Bad Request: malformed device_id encoding", {
            status: 400,
            headers: corsHeaders,
          });
        }
        const device = db.getDevice(deviceId);

        if (!device) {
          audit("frame.poll", {
            method: req.method,
            deviceId,
            clientIp: getClientIp(req),
            userAgent: req.headers.get("user-agent") || null,
            status: 404,
          });
          return new Response(isHead ? null : `Unknown device_id: ${deviceId}`, {
            status: 404,
            headers: corsHeaders,
          });
        }

        // Validate Bearer Token if configured for this device or globally
        const expectedToken = device.token || config.globalFrameToken;
        if (expectedToken) {
          const authHeader = req.headers.get("authorization") || "";
          const queryToken = url.searchParams.get("token") || "";
          const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
          const providedToken = bearerMatch ? bearerMatch[1].trim() : queryToken.trim();

          if (providedToken !== expectedToken) {
            audit("frame.poll", {
              method: req.method,
              deviceId: device.device_id,
              clientIp: getClientIp(req),
              userAgent: req.headers.get("user-agent") || null,
              status: 401,
            });
            return new Response(isHead ? null : "Unauthorized: invalid device token", {
              status: 401,
              headers: {
                ...corsHeaders,
                "WWW-Authenticate": 'Bearer realm="InkFrame"',
              },
            });
          }
        }

        // Ingest telemetry headers sent by aitjcize/esp32-photoframe firmware
        const rawBattPct = parseFiniteHeaderNumber(req.headers.get("x-battery-percentage"));
        const rawBattMv = parseFiniteHeaderNumber(req.headers.get("x-battery-voltage"));
        const rawTempC = parseFiniteHeaderNumber(
          req.headers.get("x-ambient-temperature") ?? req.headers.get("x-temperature")
        );
        const rawHumPct = parseFiniteHeaderNumber(
          req.headers.get("x-ambient-humidity") ?? req.headers.get("x-humidity")
        );
        const rawFwVer = req.headers.get("x-firmware-version");
        const rawSleepDur = parseFiniteHeaderNumber(req.headers.get("x-sleep-duration"));

        // Omit -1 as firmware sends -1 when running on USB without battery
        const batteryPct = rawBattPct !== null && rawBattPct >= 0 ? rawBattPct : null;

        // Normalize volts (e.g. 4.12) to millivolts (4120)
        const batteryMv =
          rawBattMv !== null && rawBattMv > 0
            ? rawBattMv < 20
              ? Math.round(rawBattMv * 1000)
              : Math.round(rawBattMv)
            : null;

        db.updateDeviceTelemetry(device.device_id, {
          batteryPct,
          batteryMv,
          temperatureC: rawTempC,
          humidityPct: rawHumPct,
          firmwareVersion: rawFwVer && rawFwVer.trim() ? rawFwVer.trim() : null,
          sleepDurationS: rawSleepDur !== null && rawSleepDur >= 0 ? rawSleepDur : null,
        });

        // Verify whether active note PNG actually exists before determining effective ETag
        const welcomeEtag = `"e6-welcome-${device.device_id}"`;
        const devicePngPath = device.active_note_id
          ? join(db.notesDir, `${device.active_note_id}-device.png`)
          : null;
        const activeNote = device.active_note_id ? db.getNote(device.active_note_id) : null;
        const resolvedNoteEtag = device.active_etag || activeNote?.etag || null;
        const hasActiveNoteFile = Boolean(
          devicePngPath && resolvedNoteEtag && existsSync(devicePngPath)
        );
        const activeEtag =
          hasActiveNoteFile && resolvedNoteEtag ? resolvedNoteEtag : welcomeEtag;

        // Check incoming If-None-Match caching header -> 304 saves battery & panel flash
        const clientEtag = req.headers.get("if-none-match");
        const pollLogBase = {
          method: req.method,
          deviceId: device.device_id,
          clientIp: getClientIp(req),
          userAgent: req.headers.get("user-agent") || null,
          firmwareVersion: rawFwVer && rawFwVer.trim() ? rawFwVer.trim() : null,
          activeNoteId: hasActiveNoteFile ? device.active_note_id : null,
          ifNoneMatch: clientEtag,
          activeEtag,
        };
        if (matchesIfNoneMatch(clientEtag, activeEtag)) {
          audit("frame.poll", { ...pollLogBase, status: 304, bytes: 0 });
          return new Response(null, {
            status: 304,
            headers: {
              ...corsHeaders,
              ETag: activeEtag,
              "Cache-Control": FRAME_CACHE_CONTROL,
            },
          });
        }

        // If an active note is queued and present on disk, serve its device PNG
        if (hasActiveNoteFile && devicePngPath) {
          const imgBytes = readFileSync(devicePngPath);
          audit("frame.poll", { ...pollLogBase, status: 200, bytes: imgBytes.byteLength });
          return new Response(isHead ? null : imgBytes, {
            status: 200,
            headers: {
              ...corsHeaders,
              "Content-Type": "image/png",
              "Content-Length": String(imgBytes.byteLength),
              ETag: activeEtag,
              "Cache-Control": FRAME_CACHE_CONTROL,
            },
          });
        }

        // Otherwise, serve or generate the first-boot welcome card
        const welcomePath = join(db.dataDir, `welcome-${device.device_id}.png`);
        if (!existsSync(welcomePath)) {
          const welcome = renderWelcomeFrame(device.display_name, device.device_id);
          writeFileSync(welcomePath, welcome.devicePngBuffer);
        }

        const welcomeBytes = readFileSync(welcomePath);
        audit("frame.poll", {
          ...pollLogBase,
          activeNoteId: null,
          activeEtag: welcomeEtag,
          status: 200,
          bytes: welcomeBytes.byteLength,
          welcome: true,
        });
        return new Response(isHead ? null : welcomeBytes, {
          status: 200,
          headers: {
            ...corsHeaders,
            "Content-Type": "image/png",
            "Content-Length": String(welcomeBytes.byteLength),
            ETag: welcomeEtag,
            "Cache-Control": FRAME_CACHE_CONTROL,
          },
        });
      }

      // Read-only welcome preview for Web UI (does not stamp device last_check_in)
      if (
        req.method === "GET" &&
        url.pathname.match(/^\/api\/devices\/[^/]+\/welcome\.png$/)
      ) {
        const rawDeviceId = url.pathname.split("/")[3];
        let deviceId: string;
        try {
          deviceId = decodeURIComponent(rawDeviceId);
        } catch {
          return new Response("Bad Request: malformed device_id encoding", {
            status: 400,
            headers: corsHeaders,
          });
        }
        const device = db.getDevice(deviceId);
        if (!device) {
          return new Response(`Unknown device_id: ${deviceId}`, {
            status: 404,
            headers: corsHeaders,
          });
        }

        const welcomePreviewPath = join(db.dataDir, `welcome-${device.device_id}-preview.png`);
        if (!existsSync(welcomePreviewPath)) {
          const welcome = renderWelcomeFrame(device.display_name, device.device_id);
          writeFileSync(welcomePreviewPath, welcome.previewPngBuffer);
        }

        const welcomeBytes = readFileSync(welcomePreviewPath);
        return new Response(welcomeBytes, {
          status: 200,
          headers: {
            ...corsHeaders,
            "Content-Type": "image/png",
            "Content-Length": String(welcomeBytes.byteLength),
            "Cache-Control": "no-cache",
          },
        });
      }

      // -----------------------------------------------------------------------
      // 2. Submit New Handwritten Note: POST /api/notes
      // -----------------------------------------------------------------------
      if (req.method === "POST" && url.pathname === "/api/notes") {
        const pinError = requirePin(req, config.webPin, corsHeaders);
        if (pinError) return pinError;

        const body = await req.json().catch(() => null);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return Response.json({ error: "Invalid JSON body" }, { status: 400, headers: corsHeaders });
        }

        const rawSender = body.sender;
        const rawCaption = body.caption;
        const sender = typeof rawSender === "string" ? rawSender : "Anonymous";
        const caption = typeof rawCaption === "string" ? rawCaption : "";
        const backgroundDataUrl = body.backgroundDataUrl ?? null;
        const inkDataUrl = body.inkDataUrl ?? null;
        const ditherAlgorithm = body.ditherAlgorithm ?? "floyd";
        const exposure = body.exposure;
        const contrast = body.contrast;

        if (!inkDataUrl && !backgroundDataUrl) {
          return Response.json(
            { error: "At least inkDataUrl or backgroundDataUrl is required" },
            { status: 400, headers: corsHeaders }
          );
        }

        if (
          inkDataUrl !== null &&
          inkDataUrl !== "" &&
          !isValidImageDataUrl(inkDataUrl)
        ) {
          return Response.json(
            { error: "inkDataUrl must be a valid base64 image data URL" },
            { status: 400, headers: corsHeaders }
          );
        }

        if (
          backgroundDataUrl !== null &&
          backgroundDataUrl !== "" &&
          !isValidImageDataUrl(backgroundDataUrl)
        ) {
          return Response.json(
            { error: "backgroundDataUrl must be a valid base64 image data URL" },
            { status: 400, headers: corsHeaders }
          );
        }

        if (
          typeof ditherAlgorithm !== "string" ||
          !VALID_DITHER_ALGORITHMS.has(ditherAlgorithm as DitherAlgorithm)
        ) {
          return Response.json(
            { error: `Invalid ditherAlgorithm: ${String(ditherAlgorithm)}` },
            { status: 400, headers: corsHeaders }
          );
        }

        const parsedExposure = parsePositiveFiniteNumber(exposure, 1.05);
        const parsedContrast = parsePositiveFiniteNumber(contrast, 1.15);
        if (parsedExposure === null || parsedContrast === null) {
          return Response.json(
            { error: "exposure and contrast must be positive finite numbers" },
            { status: 400, headers: corsHeaders }
          );
        }

        // Validate and resolve target devices before rendering or writing files
        const hasExplicitRecipients =
          Object.prototype.hasOwnProperty.call(body, "recipients") && body.recipients !== undefined;
        const hasExplicitRecipient =
          Object.prototype.hasOwnProperty.call(body, "recipient") && body.recipient !== undefined;
        const targetInput = hasExplicitRecipients
          ? body.recipients
          : hasExplicitRecipient
            ? body.recipient
            : "all";
        const targetDeviceIds = resolveTargetDeviceIds(targetInput, config.devices);

        if (targetDeviceIds.length === 0) {
          audit("note.create", {
            clientIp: getClientIp(req),
            userAgent: req.headers.get("user-agent") || null,
            rawRecipient: targetInput,
            targetDeviceIds: [],
            status: 400,
            error: "invalid_recipient",
          });
          return Response.json(
            { error: "Invalid, ambiguous, or unknown recipient device" },
            { status: 400, headers: corsHeaders }
          );
        }

        const normalizedBg =
          typeof backgroundDataUrl === "string" && backgroundDataUrl.trim()
            ? backgroundDataUrl.trim()
            : null;
        const normalizedInk =
          typeof inkDataUrl === "string" && inkDataUrl.trim() ? inkDataUrl.trim() : null;

        // Render dual-layer hybrid note
        let devicePngBuffer: Buffer;
        let previewPngBuffer: Buffer;
        try {
          const rendered = await renderHybridNote({
            backgroundDataUrl: normalizedBg,
            inkDataUrl: normalizedInk,
            ditherAlgorithm: ditherAlgorithm as DitherAlgorithm,
            exposure: parsedExposure,
            contrast: parsedContrast,
          });
          devicePngBuffer = rendered.devicePngBuffer;
          previewPngBuffer = rendered.previewPngBuffer;
        } catch {
          return Response.json(
            { error: "Failed to decode or render image data" },
            { status: 400, headers: corsHeaders }
          );
        }

        // Compute deterministic content ETag and collision-free note ID
        const hash = createHash("sha256").update(devicePngBuffer).digest("hex").slice(0, 10);
        const uniqueSuffix = randomBytes(3).toString("hex");
        const noteId = `${Date.now()}-${uniqueSuffix}-${hash}`;
        const etag = `"e6-${hash}"`;

        const devPath = join(db.notesDir, `${noteId}-device.png`);
        const prevPath = join(db.notesDir, `${noteId}-preview.png`);
        writeFileSync(devPath, devicePngBuffer);
        writeFileSync(prevPath, previewPngBuffer);

        try {
          db.insertNoteAndAssignDevices(
            {
              id: noteId,
              sender,
              recipient: Array.isArray(targetInput) ? targetInput.join(", ") : String(targetInput),
              recipients: targetDeviceIds,
              caption,
              etag,
              ditherAlgo: ditherAlgorithm,
            },
            targetDeviceIds
          );
        } catch (err) {
          if (existsSync(devPath)) unlinkSync(devPath);
          if (existsSync(prevPath)) unlinkSync(prevPath);
          throw err;
        }

        audit("note.create", {
          clientIp: getClientIp(req),
          userAgent: req.headers.get("user-agent") || null,
          rawRecipient: targetInput,
          targetDeviceIds,
          noteId,
          etag,
          inkBytes: normalizedInk ? normalizedInk.length : 0,
          bgBytes: normalizedBg ? normalizedBg.length : 0,
          status: 200,
        });

        return Response.json(
          {
            id: noteId,
            recipients: targetDeviceIds,
            etag,
            previewUrl: `/api/notes/${noteId}/preview.png`,
            deviceUrl: `/api/notes/${noteId}/device.png`,
          },
          { headers: corsHeaders }
        );
      }

      // -----------------------------------------------------------------------
      // 3. Re-Send Historical Note: POST /api/notes/:id/resend
      // -----------------------------------------------------------------------
      if (req.method === "POST" && url.pathname.match(/^\/api\/notes\/[^/]+\/resend$/)) {
        const pinError = requirePin(req, config.webPin, corsHeaders);
        if (pinError) return pinError;

        const parts = url.pathname.split("/");
        const noteId = parts[3];
        const note = db.getNote(noteId);
        if (!note) {
          return Response.json({ error: "Note not found" }, { status: 404, headers: corsHeaders });
        }

        const devicePngPath = join(db.notesDir, `${note.id}-device.png`);
        if (!existsSync(devicePngPath)) {
          return Response.json(
            { error: "Note image file not found on disk" },
            { status: 404, headers: corsHeaders }
          );
        }

        const parsedBody = await parseOptionalJsonObject(req);
        if (!parsedBody.ok) {
          return Response.json(
            { error: "Invalid JSON body" },
            { status: 400, headers: corsHeaders }
          );
        }
        const body = parsedBody.body;

        const hasExplicitRecipients =
          Object.prototype.hasOwnProperty.call(body, "recipients") && body.recipients !== undefined;
        const hasExplicitRecipient =
          Object.prototype.hasOwnProperty.call(body, "recipient") && body.recipient !== undefined;

        let defaultRecipients: unknown = [];
        if (!hasExplicitRecipients && !hasExplicitRecipient) {
          try {
            defaultRecipients = JSON.parse(note.recipients_json || "[]");
          } catch {
            defaultRecipients = [];
          }
        }

        const targetInput = hasExplicitRecipients
          ? (body.recipients as string | string[] | undefined)
          : hasExplicitRecipient
            ? (body.recipient as string | string[] | undefined)
            : (defaultRecipients as string | string[] | undefined);
        const targetDeviceIds = resolveTargetDeviceIds(targetInput, config.devices);

        if (targetDeviceIds.length === 0) {
          audit("note.create", {
            clientIp: getClientIp(req),
            userAgent: req.headers.get("user-agent") || null,
            rawRecipient: targetInput,
            targetDeviceIds: [],
            status: 400,
            error: "invalid_recipient",
          });
          return Response.json(
            { error: "Invalid, ambiguous, or unknown recipient device" },
            { status: 400, headers: corsHeaders }
          );
        }

        db.assignNoteToDevices(note.id, note.etag, targetDeviceIds);

        audit("note.resend", {
          clientIp: getClientIp(req),
          userAgent: req.headers.get("user-agent") || null,
          noteId: note.id,
          rawRecipient: targetInput,
          targetDeviceIds,
          etag: note.etag,
          status: 200,
        });

        return Response.json(
          {
            ok: true,
            noteId: note.id,
            etag: note.etag,
            recipients: targetDeviceIds,
          },
          { headers: corsHeaders }
        );
      }

      // -----------------------------------------------------------------------
      // 4. Delete Note: DELETE /api/notes/:id
      // -----------------------------------------------------------------------
      if (req.method === "DELETE" && url.pathname.match(/^\/api\/notes\/[^/]+$/)) {
        const pinError = requirePin(req, config.webPin, corsHeaders);
        if (pinError) return pinError;

        const noteId = url.pathname.split("/")[3];
        const deleted = db.deleteNote(noteId);
        if (!deleted) {
          return Response.json({ error: "Note not found" }, { status: 404, headers: corsHeaders });
        }

        const devP = join(db.notesDir, `${noteId}-device.png`);
        const prvP = join(db.notesDir, `${noteId}-preview.png`);
        if (existsSync(devP)) unlinkSync(devP);
        if (existsSync(prvP)) unlinkSync(prvP);

        audit("note.delete", {
          clientIp: getClientIp(req),
          noteId,
          status: 200,
        });

        return Response.json({ ok: true, deleted: noteId }, { headers: corsHeaders });
      }

      // -----------------------------------------------------------------------
      // 5. Serve Images: GET /api/notes/:id/preview.png & device.png
      // -----------------------------------------------------------------------
      if (req.method === "GET" && url.pathname.match(/^\/api\/notes\/[^/]+\/(preview|device)\.png$/)) {
        const parts = url.pathname.split("/");
        const noteId = parts[3];
        const type = parts[4].replace(".png", "");
        const filePath = join(db.notesDir, `${noteId}-${type}.png`);

        if (!existsSync(filePath)) {
          return new Response("Image not found", { status: 404, headers: corsHeaders });
        }

        const imgBytes = readFileSync(filePath);
        return new Response(imgBytes, {
          headers: {
            ...corsHeaders,
            "Content-Type": "image/png",
            "Cache-Control": "public, max-age=31536000, immutable",
          },
        });
      }

      // -----------------------------------------------------------------------
      // 6. Simulate Frame Check-In: POST /api/devices/:deviceId/simulate-poll
      // -----------------------------------------------------------------------
      if (req.method === "POST" && url.pathname.match(/^\/api\/devices\/[^/]+\/simulate-poll$/)) {
        const pinError = requirePin(req, config.webPin, corsHeaders);
        if (pinError) return pinError;

        const rawDeviceId = url.pathname.split("/")[3];
        let deviceId: string;
        try {
          deviceId = decodeURIComponent(rawDeviceId);
        } catch {
          return Response.json(
            { error: "Malformed device_id encoding" },
            { status: 400, headers: corsHeaders }
          );
        }

        const device = db.getDevice(deviceId);
        if (!device) {
          return Response.json(
            {
              simulated: true,
              status: 404,
              statusText: "404 Not Found (Unknown device)",
              etag: null,
            },
            { status: 404, headers: corsHeaders }
          );
        }

        const parsedBody = await parseOptionalJsonObject(req);
        if (!parsedBody.ok) {
          return Response.json(
            { error: "Invalid JSON body" },
            { status: 400, headers: corsHeaders }
          );
        }
        const body = parsedBody.body;

        const simulatedHeaders: Record<string, string> = {
          "x-battery-percentage": String(body.batteryPct ?? 88),
          "x-battery-voltage": String(
            typeof body.batteryMv === "number" ? body.batteryMv / 1000 : 4.05
          ),
          "x-ambient-temperature": String(body.temperatureC ?? 21.8),
          "x-ambient-humidity": String(body.humidityPct ?? 48.2),
          "x-firmware-version": String(body.firmwareVersion ?? "v2.1.0"),
          "x-sleep-duration": String(body.sleepDurationS ?? 900),
        };

        const expectedToken = device.token || config.globalFrameToken;
        const pollHeaders: Record<string, string> = { ...simulatedHeaders };
        if (expectedToken) {
          pollHeaders["authorization"] = `Bearer ${expectedToken}`;
        }

        if (typeof body.ifNoneMatch === "string" && body.ifNoneMatch) {
          simulatedHeaders["if-none-match"] = body.ifNoneMatch;
          pollHeaders["if-none-match"] = body.ifNoneMatch;
        }

        const pollReq = new Request(
          `http://localhost:${config.port}/api/frame/${encodeURIComponent(device.device_id)}`,
          {
            method: "GET",
            headers: pollHeaders,
          }
        );

        const pollRes = await server.fetch(pollReq);
        const etag = pollRes.headers.get("etag");
        const status = pollRes.status;
        const statusText =
          status === 304
            ? "304 Not Modified"
            : status === 200
              ? "200 OK (Image Refreshed)"
              : `${status} Error`;

        return Response.json(
          {
            simulated: true,
            status,
            statusText,
            etag,
            headersSent: simulatedHeaders,
          },
          { status: status >= 400 ? status : 200, headers: corsHeaders }
        );
      }

      // -----------------------------------------------------------------------
      // 7. System State: GET /api/state
      // -----------------------------------------------------------------------
      if (req.method === "GET" && url.pathname === "/api/state") {
        const devices = db.getAllDevices();
        const notes = db.getRecentNotes(50);
        return Response.json(
          {
            devices,
            notes,
            config: {
              devices: config.devices.map((d) => ({
                id: d.id,
                name: d.name,
                hasToken: Boolean(d.token || config.globalFrameToken),
                sortOrder: d.sortOrder,
              })),
              webPinRequired: Boolean(config.webPin),
            },
          },
          {
            headers: {
              ...corsHeaders,
              "Cache-Control": "no-store",
            },
          }
        );
      }

      // Unmatched /api/* routes return JSON 404 rather than SPA HTML
      if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
        return Response.json(
          { error: `Not found: ${req.method} ${url.pathname}` },
          { status: 404, headers: corsHeaders }
        );
      }

      // -----------------------------------------------------------------------
      // 8. Static Web UI Files (dist/client/)
      // -----------------------------------------------------------------------
      const staticDir = resolve(process.cwd(), "dist/client");
      const relativePath = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
      const filePath = resolve(staticDir, relativePath);
      const isInsideStaticDir =
        filePath === staticDir || filePath.startsWith(`${staticDir}${sep}`);

      if (isInsideStaticDir && existsSync(filePath) && statSync(filePath).isFile()) {
        return new Response(Bun.file(filePath));
      }

      // Fallback for SPA routing if index.html exists
      const indexPath = join(staticDir, "index.html");
      if (existsSync(indexPath) && statSync(indexPath).isFile()) {
        return new Response(Bun.file(indexPath));
      }

      // Fallback response if static UI hasn't been built yet
      return new Response(
        `<!DOCTYPE html>
<html>
  <head>
    <title>InkFrame Duo Server</title>
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <style>
      body { font-family: system-ui, sans-serif; max-width: 600px; margin: 40px auto; padding: 0 20px; line-height: 1.5; color: #1e1e1e; background: #fdfcf9; }
      h1 { color: #25467a; }
      code { background: #e8e4d9; padding: 2px 6px; border-radius: 4px; }
      a { color: #9e2a1f; }
    </style>
  </head>
  <body>
    <h1>InkFrame Duo Server is Running</h1>
    <p>API is active. To launch the web studio interface:</p>
    <ul>
      <li>In production / docker: Run <code>bun run build</code> then refresh this page.</li>
      <li>In development: Run <code>bun run dev:client</code> for Vite hot reloading on port 5173.</li>
    </ul>
    <p>API Endpoints: <a href="/api/state">/api/state</a> | <a href="/api/health">/api/health</a></p>
  </body>
</html>`,
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "text/html; charset=utf-8" },
        }
      );
    },
  });

  return { server, config, db };
}

// Auto-start server when run directly
if (import.meta.main) {
  const { config } = createServer();
  console.log(`🖼️  InkFrame Duo server listening on http://localhost:${config.port}`);
  console.log(
    `📡 Configured frames: ${config.devices.map((d) => `${d.name} (/api/frame/${d.id})`).join(", ")}`
  );
}
