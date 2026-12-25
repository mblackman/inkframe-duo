import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { parseDevicesConfig, resolveTargetDeviceIds, type AppConfig } from "./config";
import { AppDatabase } from "./db";
import { createServer, type AuditLogEntry } from "./index";
import { HEIGHT, SPECTRA_6_PALETTE, WIDTH } from "./palette";

function makeSolidInkDataUrl(colorHex: string, rect?: { x: number; y: number; w: number; h: number }): string {
  const canvas = createCanvas(WIDTH, HEIGHT);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = colorHex;
  const r = rect ?? { x: 40, y: 40, w: 200, h: 120 };
  ctx.fillRect(r.x, r.y, r.w, r.h);
  return canvas.toDataURL("image/png");
}

function makeGradientBgDataUrl(startHex: string, endHex: string): string {
  const canvas = createCanvas(WIDTH, HEIGHT);
  const ctx = canvas.getContext("2d");
  const grad = ctx.createLinearGradient(0, 0, WIDTH, HEIGHT);
  grad.addColorStop(0, startHex);
  grad.addColorStop(1, endHex);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  return canvas.toDataURL("image/png");
}

describe("Upload Logic, Multi-Frame Isolation, and Failure Cases", () => {
  let testDir: string;
  let testDb: AppDatabase;
  let activeServers: Array<ReturnType<typeof Bun.serve>> = [];

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), "inkframe-upload-test-"));
    testDb = new AppDatabase(testDir);
    activeServers = [];
  });

  afterEach(() => {
    for (const s of activeServers) {
      try {
        s.stop(true);
      } catch {
        // Ignore server shutdown errors
      }
    }
    activeServers = [];
    try {
      testDb.close();
      rmSync(testDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  function setupServer(
    options: {
      devices?: string;
      token?: string;
      webPin?: string;
      log?: (entry: AuditLogEntry) => void;
    } = {}
  ) {
    const config: AppConfig = {
      port: 0,
      dataDir: testDir,
      globalFrameToken: options.token,
      webPin: options.webPin,
      devices: parseDevicesConfig(
        options.devices ?? "harn-frame:Harn's Frame,matt-frame:Matt's Frame",
        options.token
      ),
    };
    const instance = createServer(config, testDb, options.log ? { log: options.log } : undefined);
    activeServers.push(instance.server);
    return instance;
  }

  async function uploadNote(
    server: ReturnType<typeof Bun.serve>,
    payload: Record<string, unknown>,
    extraHeaders: Record<string, string> = {}
  ) {
    return server.fetch(
      new Request("http://localhost/api/notes", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...extraHeaders,
        },
        body: JSON.stringify(payload),
      })
    );
  }

  // ---------------------------------------------------------------------------
  // 1. Reported Live Scenarios & Multi-Frame Isolation
  // ---------------------------------------------------------------------------
  describe("Multi-Frame Isolation & Bug Scenario Reproductions", () => {
    it("fresh install: uploading to one frame never leaks onto the other frame", async () => {
      const { server } = setupServer();
      const imageA = makeSolidInkDataUrl("#ff0000", { x: 20, y: 20, w: 300, h: 200 });

      // Upload only to harn-frame
      const uploadRes = await uploadNote(server, {
        recipient: "harn-frame",
        sender: "Web Studio",
        inkDataUrl: imageA,
      });
      expect(uploadRes.status).toBe(200);
      const noteA = await uploadRes.json();
      expect(noteA.recipients).toEqual(["harn-frame"]);

      // Verify SQLite device rows
      const harnDev = testDb.getDevice("harn-frame")!;
      const mattDev = testDb.getDevice("matt-frame")!;
      expect(harnDev.active_note_id).toBe(noteA.id);
      expect(harnDev.active_etag).toBe(noteA.etag);
      expect(mattDev.active_note_id).toBeNull();
      expect(mattDev.active_etag).toBe('"e6-welcome-matt-frame"');

      // Poll both frames and inspect exact PNG bytes
      const harnPoll1 = await server.fetch(new Request("http://localhost/api/frame/harn-frame"));
      const mattPoll1 = await server.fetch(new Request("http://localhost/api/frame/matt-frame"));
      expect(harnPoll1.status).toBe(200);
      expect(mattPoll1.status).toBe(200);
      expect(harnPoll1.headers.get("etag")).toBe(noteA.etag);
      expect(mattPoll1.headers.get("etag")).toBe('"e6-welcome-matt-frame"');

      const harnBytes = Buffer.from(await harnPoll1.arrayBuffer());
      const mattBytes = Buffer.from(await mattPoll1.arrayBuffer());
      const storedNoteABytes = readFileSync(join(testDb.notesDir, `${noteA.id}-device.png`));

      expect(harnBytes.equals(storedNoteABytes)).toBe(true);
      expect(mattBytes.equals(storedNoteABytes)).toBe(false);

      // Repeated polling with ETags keeps both frames strictly isolated
      const harnPoll2 = await server.fetch(
        new Request("http://localhost/api/frame/harn-frame", {
          headers: { "if-none-match": noteA.etag },
        })
      );
      const mattPoll2 = await server.fetch(
        new Request("http://localhost/api/frame/matt-frame", {
          headers: { "if-none-match": '"e6-welcome-matt-frame"' },
        })
      );
      expect(harnPoll2.status).toBe(304);
      expect(mattPoll2.status).toBe(304);
    });

    it("sequential A -> matt, B -> harn, C -> all serves C (never B) to both frames", async () => {
      const { server } = setupServer();
      const imageA = makeSolidInkDataUrl("#ff0000", { x: 10, y: 10, w: 120, h: 120 });
      const imageB = makeSolidInkDataUrl("#0000ff", { x: 200, y: 100, w: 180, h: 180 });
      const imageC = makeSolidInkDataUrl("#00ff00", { x: 400, y: 200, w: 220, h: 150 });

      // Step 1: Upload A to matt-frame
      const resA = await uploadNote(server, { recipient: "matt-frame", inkDataUrl: imageA });
      expect(resA.status).toBe(200);
      const noteA = await resA.json();
      expect(noteA.recipients).toEqual(["matt-frame"]);

      const mattPollA = await server.fetch(new Request("http://localhost/api/frame/matt-frame"));
      expect(mattPollA.status).toBe(200);
      expect(mattPollA.headers.get("etag")).toBe(noteA.etag);
      const bytesA = readFileSync(join(testDb.notesDir, `${noteA.id}-device.png`));
      expect(Buffer.from(await mattPollA.arrayBuffer()).equals(bytesA)).toBe(true);

      // Step 2: Upload B to harn-frame
      const resB = await uploadNote(server, { recipient: "harn-frame", inkDataUrl: imageB });
      expect(resB.status).toBe(200);
      const noteB = await resB.json();
      expect(noteB.recipients).toEqual(["harn-frame"]);
      expect(noteB.etag).not.toBe(noteA.etag);

      // Matt polls with etagA -> still 304; Harn polls -> 200 with B
      const mattStillA = await server.fetch(
        new Request("http://localhost/api/frame/matt-frame", {
          headers: { "if-none-match": noteA.etag },
        })
      );
      expect(mattStillA.status).toBe(304);

      const harnPollB = await server.fetch(new Request("http://localhost/api/frame/harn-frame"));
      expect(harnPollB.status).toBe(200);
      expect(harnPollB.headers.get("etag")).toBe(noteB.etag);
      const bytesB = readFileSync(join(testDb.notesDir, `${noteB.id}-device.png`));
      expect(Buffer.from(await harnPollB.arrayBuffer()).equals(bytesB)).toBe(true);

      // Step 3: Upload C to all frames
      const resC = await uploadNote(server, { recipient: "all", inkDataUrl: imageC });
      expect(resC.status).toBe(200);
      const noteC = await resC.json();
      expect(noteC.recipients).toEqual(["harn-frame", "matt-frame"]);
      expect(noteC.etag).not.toBe(noteB.etag);
      expect(noteC.etag).not.toBe(noteA.etag);
      const bytesC = readFileSync(join(testDb.notesDir, `${noteC.id}-device.png`));
      expect(bytesC.equals(bytesB)).toBe(false);

      // Both frames poll sending their previous ETags (etagA and etagB)
      const mattPollC = await server.fetch(
        new Request("http://localhost/api/frame/matt-frame", {
          headers: { "if-none-match": noteA.etag },
        })
      );
      const harnPollC = await server.fetch(
        new Request("http://localhost/api/frame/harn-frame", {
          headers: { "if-none-match": noteB.etag },
        })
      );

      expect(mattPollC.status).toBe(200);
      expect(harnPollC.status).toBe(200);
      expect(mattPollC.headers.get("etag")).toBe(noteC.etag);
      expect(harnPollC.headers.get("etag")).toBe(noteC.etag);

      const mattBytesC = Buffer.from(await mattPollC.arrayBuffer());
      const harnBytesC = Buffer.from(await harnPollC.arrayBuffer());
      expect(mattBytesC.equals(bytesC)).toBe(true);
      expect(harnBytesC.equals(bytesC)).toBe(true);
      expect(mattBytesC.equals(bytesB)).toBe(false);
      expect(harnBytesC.equals(bytesB)).toBe(false);

      // Subsequent polls with etagC return 304 for both
      const matt304 = await server.fetch(
        new Request("http://localhost/api/frame/matt-frame", {
          headers: { "if-none-match": noteC.etag },
        })
      );
      const harn304 = await server.fetch(
        new Request("http://localhost/api/frame/harn-frame", {
          headers: { "if-none-match": noteC.etag },
        })
      );
      expect(matt304.status).toBe(304);
      expect(harn304.status).toBe(304);
    });

    it("handles concurrent uploads to different frames without cross-contamination", async () => {
      const { server } = setupServer();
      const redInk = makeSolidInkDataUrl("#ff0000", { x: 10, y: 10, w: 150, h: 150 });
      const blueInk = makeSolidInkDataUrl("#0000ff", { x: 300, y: 200, w: 150, h: 150 });

      const [harnRes, mattRes] = await Promise.all([
        uploadNote(server, { recipient: "harn-frame", inkDataUrl: redInk }),
        uploadNote(server, { recipient: "matt-frame", inkDataUrl: blueInk }),
      ]);

      expect(harnRes.status).toBe(200);
      expect(mattRes.status).toBe(200);
      const harnNote = await harnRes.json();
      const mattNote = await mattRes.json();

      expect(harnNote.id).not.toBe(mattNote.id);
      expect(harnNote.etag).not.toBe(mattNote.etag);
      expect(testDb.getDevice("harn-frame")?.active_note_id).toBe(harnNote.id);
      expect(testDb.getDevice("matt-frame")?.active_note_id).toBe(mattNote.id);

      const [harnPoll, mattPoll] = await Promise.all([
        server.fetch(new Request("http://localhost/api/frame/harn-frame")),
        server.fetch(new Request("http://localhost/api/frame/matt-frame")),
      ]);
      const harnBytes = Buffer.from(await harnPoll.arrayBuffer());
      const mattBytes = Buffer.from(await mattPoll.arrayBuffer());
      expect(harnBytes.equals(readFileSync(join(testDb.notesDir, `${harnNote.id}-device.png`)))).toBe(true);
      expect(mattBytes.equals(readFileSync(join(testDb.notesDir, `${mattNote.id}-device.png`)))).toBe(true);
      expect(harnBytes.equals(mattBytes)).toBe(false);
    });

    it("handles concurrent identical-content uploads in the same millisecond without PK collision", async () => {
      const { server } = setupServer();
      const identicalInk = makeSolidInkDataUrl("#1e1e1e", { x: 50, y: 50, w: 100, h: 100 });

      const originalNow = Date.now;
      Date.now = () => 1798219999999;
      try {
        const [res1, res2] = await Promise.all([
          uploadNote(server, { recipient: "harn-frame", inkDataUrl: identicalInk }),
          uploadNote(server, { recipient: "matt-frame", inkDataUrl: identicalInk }),
        ]);

        expect(res1.status).toBe(200);
        expect(res2.status).toBe(200);
        const note1 = await res1.json();
        const note2 = await res2.json();

        expect(note1.id).not.toBe(note2.id);
        expect(note1.etag).toBe(note2.etag);
        expect(existsSync(join(testDb.notesDir, `${note1.id}-device.png`))).toBe(true);
        expect(existsSync(join(testDb.notesDir, `${note2.id}-device.png`))).toBe(true);
      } finally {
        Date.now = originalNow;
      }
    });

    it("resends an older note to a single frame or original recipients without affecting other frames", async () => {
      const { server } = setupServer();
      const noteA = await (
        await uploadNote(server, {
          recipient: "matt-frame",
          inkDataUrl: makeSolidInkDataUrl("#ff0000"),
        })
      ).json();
      const noteB = await (
        await uploadNote(server, {
          recipient: "harn-frame",
          inkDataUrl: makeSolidInkDataUrl("#0000ff"),
        })
      ).json();
      const noteC = await (
        await uploadNote(server, {
          recipient: "all",
          inkDataUrl: makeSolidInkDataUrl("#00ff00"),
        })
      ).json();

      expect(testDb.getDevice("matt-frame")?.active_note_id).toBe(noteC.id);
      expect(testDb.getDevice("harn-frame")?.active_note_id).toBe(noteC.id);

      // Resend noteB with empty body -> uses original recipients_json (["harn-frame"] only)
      const resendOriginal = await server.fetch(
        new Request(`http://localhost/api/notes/${noteB.id}/resend`, {
          method: "POST",
        })
      );
      expect(resendOriginal.status).toBe(200);
      const resendOrigJson = await resendOriginal.json();
      expect(resendOrigJson.recipients).toEqual(["harn-frame"]);
      expect(testDb.getDevice("harn-frame")?.active_note_id).toBe(noteB.id);
      expect(testDb.getDevice("matt-frame")?.active_note_id).toBe(noteC.id);

      // Resend noteA explicitly to harn-frame only -> matt-frame stays on noteC
      const resendTarget = await server.fetch(
        new Request(`http://localhost/api/notes/${noteA.id}/resend`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ recipient: "harn-frame" }),
        })
      );
      expect(resendTarget.status).toBe(200);
      expect(testDb.getDevice("harn-frame")?.active_note_id).toBe(noteA.id);
      expect(testDb.getDevice("matt-frame")?.active_note_id).toBe(noteC.id);
    });
  });

  // ---------------------------------------------------------------------------
  // 2. Core Upload Persistence, Rendering & Retrieval
  // ---------------------------------------------------------------------------
  describe("Core Upload Persistence & Rendering", () => {
    it("supports backgroundDataUrl-only uploads and serves matching device/preview PNGs", async () => {
      const { server } = setupServer();
      const bgUrl = makeGradientBgDataUrl("#d9b82c", "#25467a");

      const res = await uploadNote(server, {
        recipient: "harn-frame",
        backgroundDataUrl: bgUrl,
        ditherAlgorithm: "atkinson",
        caption: "Sunset photo",
        sender: "Matt",
      });
      expect(res.status).toBe(200);
      const data = await res.json();

      expect(data.previewUrl).toBe(`/api/notes/${data.id}/preview.png`);
      expect(data.deviceUrl).toBe(`/api/notes/${data.id}/device.png`);

      const previewRes = await server.fetch(new Request(`http://localhost${data.previewUrl}`));
      const deviceRes = await server.fetch(new Request(`http://localhost${data.deviceUrl}`));
      const frameRes = await server.fetch(new Request("http://localhost/api/frame/harn-frame"));

      expect(previewRes.status).toBe(200);
      expect(deviceRes.status).toBe(200);
      expect(frameRes.status).toBe(200);

      const deviceBytes = Buffer.from(await deviceRes.arrayBuffer());
      const frameBytes = Buffer.from(await frameRes.arrayBuffer());
      expect(deviceBytes.equals(frameBytes)).toBe(true);

      const img = await loadImage(deviceBytes);
      expect(img.width).toBe(WIDTH);
      expect(img.height).toBe(HEIGHT);

      const noteRow = testDb.getNote(data.id);
      expect(noteRow?.caption).toBe("Sunset photo");
      expect(noteRow?.sender).toBe("Matt");
      expect(noteRow?.dither_algo).toBe("atkinson");
    });

    it("supports targeting a subset of 3 configured devices via recipients array", async () => {
      const { server } = setupServer({
        devices: "harn-frame:Harn's Frame,matt-frame:Matt's Frame,kitchen:Kitchen Frame",
      });

      const res = await uploadNote(server, {
        recipients: ["harn-frame", "kitchen"],
        inkDataUrl: makeSolidInkDataUrl("#2d6a3e"),
      });
      expect(res.status).toBe(200);
      const created = await res.json();
      expect(created.recipients).toEqual(["harn-frame", "kitchen"]);

      expect(testDb.getDevice("harn-frame")?.active_note_id).toBe(created.id);
      expect(testDb.getDevice("kitchen")?.active_note_id).toBe(created.id);
      expect(testDb.getDevice("matt-frame")?.active_note_id).toBeNull();
    });

    it("handles case-insensitive device IDs for upload and polling", async () => {
      const { server } = setupServer();
      const res = await uploadNote(server, {
        recipient: "HARN-FRAME",
        inkDataUrl: makeSolidInkDataUrl("#9e2a1f"),
      });
      expect(res.status).toBe(200);
      const created = await res.json();
      expect(created.recipients).toEqual(["harn-frame"]);

      const poll = await server.fetch(new Request("http://localhost/api/frame/HARN-FRAME"));
      expect(poll.status).toBe(200);
      expect(poll.headers.get("etag")).toBe(created.etag);
    });

    it("returns recent notes in deterministic newest-first order even within the same second", async () => {
      const { server } = setupServer();
      const n1 = await (
        await uploadNote(server, {
          recipient: "harn-frame",
          caption: "first",
          inkDataUrl: makeSolidInkDataUrl("#ff0000"),
        })
      ).json();
      const n2 = await (
        await uploadNote(server, {
          recipient: "harn-frame",
          caption: "second",
          inkDataUrl: makeSolidInkDataUrl("#00ff00"),
        })
      ).json();
      const n3 = await (
        await uploadNote(server, {
          recipient: "harn-frame",
          caption: "third",
          inkDataUrl: makeSolidInkDataUrl("#0000ff"),
        })
      ).json();

      const stateRes = await server.fetch(new Request("http://localhost/api/state"));
      const state = await stateRes.json();
      const ids = state.notes.map((n: any) => n.id);
      expect(ids.slice(0, 3)).toEqual([n3.id, n2.id, n1.id]);
    });

    it("accepts backgroundDataUrl when inkDataUrl is empty string and handles non-string sender/caption safely", async () => {
      const { server } = setupServer();
      const res = await uploadNote(server, {
        recipient: "harn-frame",
        backgroundDataUrl: makeGradientBgDataUrl("#e8e4d9", "#25467a"),
        inkDataUrl: "",
        sender: { nested: true },
        caption: 42,
      });
      expect(res.status).toBe(200);
      const created = await res.json();
      const row = testDb.getNote(created.id);
      expect(row?.sender).toBe("Anonymous");
      expect(row?.caption).toBeNull();
    });

    it("returns 404 for unknown note image downloads", async () => {
      const { server } = setupServer();
      const prev = await server.fetch(new Request("http://localhost/api/notes/missing-id/preview.png"));
      const dev = await server.fetch(new Request("http://localhost/api/notes/missing-id/device.png"));
      expect(prev.status).toBe(404);
      expect(dev.status).toBe(404);
    });
  });

  // ---------------------------------------------------------------------------
  // 3. Recipient Routing Failure Cases
  // ---------------------------------------------------------------------------
  describe("Recipient Resolution & Routing Failure Cases", () => {
    it("does NOT silently broadcast to all devices when recipients is an empty array", async () => {
      const { server } = setupServer();

      const res = await uploadNote(server, {
        recipients: [],
        inkDataUrl: makeSolidInkDataUrl("#ff0000"),
      });

      expect(res.status).toBe(400);
      expect(testDb.getDevice("harn-frame")?.active_note_id).toBeNull();
      expect(testDb.getDevice("matt-frame")?.active_note_id).toBeNull();
      expect(testDb.getRecentNotes()).toHaveLength(0);
    });

    it("does NOT silently broadcast to all devices when recipient is whitespace-only", async () => {
      const { server } = setupServer();

      const res = await uploadNote(server, {
        recipient: "   ",
        inkDataUrl: makeSolidInkDataUrl("#ff0000"),
      });

      expect(res.status).toBe(400);
      expect(testDb.getDevice("harn-frame")?.active_note_id).toBeNull();
      expect(testDb.getDevice("matt-frame")?.active_note_id).toBeNull();
    });

    it("does NOT silently broadcast when resend receives empty recipients array", async () => {
      const { server } = setupServer();
      const created = await (
        await uploadNote(server, {
          recipient: "harn-frame",
          inkDataUrl: makeSolidInkDataUrl("#ff0000"),
        })
      ).json();

      const resendRes = await server.fetch(
        new Request(`http://localhost/api/notes/${created.id}/resend`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ recipients: [] }),
        })
      );

      expect(resendRes.status).toBe(400);
      expect(testDb.getDevice("matt-frame")?.active_note_id).toBeNull();
    });

    it("rejects unknown device IDs with 400 instead of writing orphan files and updating 0 devices", async () => {
      const { server } = setupServer();

      const res = await uploadNote(server, {
        recipient: "ghost-frame",
        inkDataUrl: makeSolidInkDataUrl("#ff0000"),
      });

      expect(res.status).toBe(400);
      expect(testDb.getRecentNotes()).toHaveLength(0);
      expect(testDb.getDevice("harn-frame")?.active_note_id).toBeNull();
      expect(testDb.getDevice("matt-frame")?.active_note_id).toBeNull();
    });

    it("rejects ambiguous substring recipient aliases instead of silently routing to the first device", async () => {
      const { server } = setupServer();
      const devices = parseDevicesConfig("harn-frame:Harn's Frame,matt-frame:Matt's Frame");

      // "frame" matches BOTH harn-frame and matt-frame
      expect(resolveTargetDeviceIds("frame", devices)).toEqual([]);

      const res = await uploadNote(server, {
        recipient: "frame",
        inkDataUrl: makeSolidInkDataUrl("#ff0000"),
      });
      expect(res.status).toBe(400);
      expect(testDb.getDevice("harn-frame")?.active_note_id).toBeNull();
      expect(testDb.getDevice("matt-frame")?.active_note_id).toBeNull();
    });

    it("does not match an unknown longer ID against a shorter configured ID prefix", async () => {
      const devices = parseDevicesConfig("harn-frame:Harn's Frame,matt-frame:Matt's Frame");
      expect(resolveTargetDeviceIds("harn-frame-2", devices)).toEqual([]);
    });

    it("still resolves unambiguous short aliases accurately", () => {
      const devices = parseDevicesConfig("harn-frame:Harn's Frame,matt-frame:Matt's Frame");
      expect(resolveTargetDeviceIds("harn", devices)).toEqual(["harn-frame"]);
      expect(resolveTargetDeviceIds("matt", devices)).toEqual(["matt-frame"]);
    });

    it("rejects mixed valid + unknown recipients atomically without partial updates", async () => {
      const { server } = setupServer();
      const res = await uploadNote(server, {
        recipients: ["harn-frame", "does-not-exist"],
        inkDataUrl: makeSolidInkDataUrl("#ff0000"),
      });

      expect(res.status).toBe(400);
      expect(testDb.getDevice("harn-frame")?.active_note_id).toBeNull();
      expect(testDb.getRecentNotes()).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------
  // 4. Upload Input Validation & Rendering Failure Cases
  // ---------------------------------------------------------------------------
  describe("Upload Input Validation & Rendering Failure Cases", () => {
    it("returns 400 for invalid JSON, non-object JSON, and missing image data", async () => {
      const { server } = setupServer();

      const badJson = await server.fetch(
        new Request("http://localhost/api/notes", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{not-json",
        })
      );
      expect(badJson.status).toBe(400);

      const arrayBody = await server.fetch(
        new Request("http://localhost/api/notes", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "[]",
        })
      );
      expect(arrayBody.status).toBe(400);

      const missingImages = await uploadNote(server, {
        recipient: "harn-frame",
        caption: "No drawing attached",
      });
      expect(missingImages.status).toBe(400);
    });

    it("returns 400 (not unhandled 500) for corrupted inkDataUrl or backgroundDataUrl", async () => {
      const { server } = setupServer();

      const corruptInk = await uploadNote(server, {
        recipient: "harn-frame",
        inkDataUrl: "data:image/png;base64,NOT_VALID_PNG_BYTES!!!",
      });
      expect(corruptInk.status).toBe(400);
      expect(corruptInk.headers.get("access-control-allow-origin")).toBe("*");

      const corruptBg = await uploadNote(server, {
        recipient: "harn-frame",
        backgroundDataUrl: "data:image/jpeg;base64,AAAA",
      });
      expect(corruptBg.status).toBe(400);
      expect(corruptBg.headers.get("access-control-allow-origin")).toBe("*");

      expect(testDb.getRecentNotes()).toHaveLength(0);
      expect(testDb.getDevice("harn-frame")?.active_note_id).toBeNull();
    });

    it("rejects non-data-URL image inputs to prevent local file read or SSRF", async () => {
      const { server } = setupServer();

      for (const dangerousInput of [
        "/etc/passwd",
        "file:///etc/passwd",
        "http://127.0.0.1:8080/secret.png",
        "https://example.com/image.png",
        12345,
      ]) {
        const res = await uploadNote(server, {
          recipient: "harn-frame",
          backgroundDataUrl: dangerousInput,
        });
        expect(res.status).toBe(400);
      }

      expect(testDb.getRecentNotes()).toHaveLength(0);
    });

    it("rejects invalid ditherAlgorithm values with 400", async () => {
      const { server } = setupServer();
      const res = await uploadNote(server, {
        recipient: "harn-frame",
        inkDataUrl: makeSolidInkDataUrl("#000000"),
        ditherAlgorithm: "unsupported-algo",
      });
      expect(res.status).toBe(400);
    });

    it("rejects invalid exposure or contrast values (null, NaN, negative, non-numeric)", async () => {
      const { server } = setupServer();
      const bgUrl = makeGradientBgDataUrl("#ffffff", "#9e2a1f");

      for (const badParams of [
        { exposure: null },
        { exposure: "not-a-number" },
        { exposure: -1 },
        { exposure: 0 },
        { exposure: [1] },
        { contrast: null },
        { contrast: "bad" },
        { contrast: -2 },
        { contrast: [1] },
      ]) {
        const res = await uploadNote(server, {
          recipient: "harn-frame",
          backgroundDataUrl: bgUrl,
          ...badParams,
        });
        expect(res.status).toBe(400);
      }
    });

    it("rejects SVG and empty base64 data URLs while accepting whitespace-padded raster data URLs", async () => {
      const { server } = setupServer();
      const svgBase64 = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>'
      ).toString("base64");

      const svgRes = await uploadNote(server, {
        recipient: "harn-frame",
        backgroundDataUrl: `data:image/svg+xml;base64,${svgBase64}`,
      });
      expect(svgRes.status).toBe(400);

      const emptyBase64Res = await uploadNote(server, {
        recipient: "harn-frame",
        inkDataUrl: "data:image/png;base64,",
      });
      expect(emptyBase64Res.status).toBe(400);

      const paddedValid = await uploadNote(server, {
        recipient: "harn-frame",
        inkDataUrl: `  ${makeSolidInkDataUrl("#9e2a1f")}  `,
      });
      expect(paddedValid.status).toBe(200);
    });

    it("rejects malformed or non-object JSON on resend without mutating device state, and handles corrupted recipients_json", async () => {
      const { server } = setupServer();
      const noteA = await (
        await uploadNote(server, {
          recipient: "matt-frame",
          inkDataUrl: makeSolidInkDataUrl("#ff0000"),
        })
      ).json();
      const noteB = await (
        await uploadNote(server, {
          recipient: "harn-frame",
          inkDataUrl: makeSolidInkDataUrl("#0000ff"),
        })
      ).json();

      for (const badBody of ["{not-json", "[]", '"harn-frame"', "123", "null"]) {
        const res = await server.fetch(
          new Request(`http://localhost/api/notes/${noteB.id}/resend`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: badBody,
          })
        );
        expect(res.status).toBe(400);
      }

      // Neither device was mutated by the rejected resends
      expect(testDb.getDevice("matt-frame")?.active_note_id).toBe(noteA.id);
      expect(testDb.getDevice("harn-frame")?.active_note_id).toBe(noteB.id);

      // Corrupted recipients_json in DB must return 400 (not unhandled 500)
      testDb.db
        .prepare("UPDATE notes SET recipients_json = '{corrupt' WHERE id = $id")
        .run({ $id: noteB.id });
      const corruptRes = await server.fetch(
        new Request(`http://localhost/api/notes/${noteB.id}/resend`, { method: "POST" })
      );
      expect(corruptRes.status).toBe(400);
      expect(corruptRes.headers.get("access-control-allow-origin")).toBe("*");
    });

    it("rejects unauthorized PIN requests without modifying DB or files", async () => {
      const { server } = setupServer({ webPin: "9876" });

      const unauth = await uploadNote(server, {
        recipient: "harn-frame",
        inkDataUrl: makeSolidInkDataUrl("#000000"),
      });
      expect(unauth.status).toBe(401);
      expect(testDb.getRecentNotes()).toHaveLength(0);
      expect(testDb.getDevice("harn-frame")?.active_note_id).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // 5. Deletion, Missing Disk Files & ETag Poisoning Failure Cases
  // ---------------------------------------------------------------------------
  describe("Deletion, Missing Files & ETag Integrity", () => {
    it("deleting an active note resets device active_note_id and active_etag so frame does not get stale 304 or poisoned ETag", async () => {
      const { server } = setupServer();
      const created = await (
        await uploadNote(server, {
          recipient: "harn-frame",
          inkDataUrl: makeSolidInkDataUrl("#ff0000"),
        })
      ).json();

      // Confirm frame has note active
      expect(testDb.getDevice("harn-frame")?.active_note_id).toBe(created.id);
      expect(testDb.getDevice("harn-frame")?.active_etag).toBe(created.etag);

      // Delete the active note
      const delRes = await server.fetch(
        new Request(`http://localhost/api/notes/${created.id}`, { method: "DELETE" })
      );
      expect(delRes.status).toBe(200);

      // Device record must be cleanly reset to welcome state
      const afterDel = testDb.getDevice("harn-frame")!;
      expect(afterDel.active_note_id).toBeNull();
      expect(afterDel.active_etag).toBe('"e6-welcome-harn-frame"');

      // Polling with the deleted note's ETag MUST NOT return 304
      const pollWithOldEtag = await server.fetch(
        new Request("http://localhost/api/frame/harn-frame", {
          headers: { "if-none-match": created.etag },
        })
      );
      expect(pollWithOldEtag.status).toBe(200);
      expect(pollWithOldEtag.headers.get("etag")).toBe('"e6-welcome-harn-frame"');
    });

    it("returns 404 when deleting a nonexistent note", async () => {
      const { server } = setupServer();
      const res = await server.fetch(
        new Request("http://localhost/api/notes/nonexistent-note-id", { method: "DELETE" })
      );
      expect(res.status).toBe(404);
    });

    it("does not return 304 or poison welcome ETag when active note PNG is missing on disk", async () => {
      const { server } = setupServer();
      const created = await (
        await uploadNote(server, {
          recipient: "harn-frame",
          inkDataUrl: makeSolidInkDataUrl("#25467a"),
        })
      ).json();

      // Simulate missing device PNG on disk while DB still points to note
      unlinkSync(join(testDb.notesDir, `${created.id}-device.png`));

      // Poll WITH the missing note's ETag -> must fall back to welcome with welcome ETag (200, NOT 304!)
      const pollWithMatch = await server.fetch(
        new Request("http://localhost/api/frame/harn-frame", {
          headers: { "if-none-match": created.etag },
        })
      );
      expect(pollWithMatch.status).toBe(200);
      expect(pollWithMatch.headers.get("etag")).toBe('"e6-welcome-harn-frame"');

      // Poll WITHOUT If-None-Match -> must also serve welcome ETag (NOT the missing note's ETag!)
      const pollFresh = await server.fetch(new Request("http://localhost/api/frame/harn-frame"));
      expect(pollFresh.status).toBe(200);
      expect(pollFresh.headers.get("etag")).toBe('"e6-welcome-harn-frame"');
    });

    it("returns 404 when resending a nonexistent note or a note with missing PNG file", async () => {
      const { server } = setupServer();

      const missingNoteRes = await server.fetch(
        new Request("http://localhost/api/notes/does-not-exist/resend", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ recipient: "harn-frame" }),
        })
      );
      expect(missingNoteRes.status).toBe(404);

      const created = await (
        await uploadNote(server, {
          recipient: "harn-frame",
          inkDataUrl: makeSolidInkDataUrl("#9e2a1f"),
        })
      ).json();

      unlinkSync(join(testDb.notesDir, `${created.id}-device.png`));

      const missingFileResend = await server.fetch(
        new Request(`http://localhost/api/notes/${created.id}/resend`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ recipient: "matt-frame" }),
        })
      );
      expect(missingFileResend.status).toBe(404);
      expect(testDb.getDevice("matt-frame")?.active_note_id).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // 6. Frame Polling Protocol, ETag, Telemetry & Auth Failure Cases
  // ---------------------------------------------------------------------------
  describe("Frame Polling Protocol & Telemetry Edge Cases", () => {
    it("returns 404 for unknown device and 400 for malformed URL encoding", async () => {
      const { server } = setupServer();

      const unknown = await server.fetch(new Request("http://localhost/api/frame/unknown-frame"));
      expect(unknown.status).toBe(404);

      const malformed = await server.fetch(new Request("http://localhost/api/frame/%E0%A4%A"));
      expect(malformed.status).toBe(400);
    });

    it("handles weak ETags, unquoted ETags, multi-ETag lists, and wildcard If-None-Match", async () => {
      const { server } = setupServer();
      const created = await (
        await uploadNote(server, {
          recipient: "harn-frame",
          inkDataUrl: makeSolidInkDataUrl("#1e1e1e"),
        })
      ).json();
      const rawTag = created.etag.replace(/^"|"$/g, "");

      for (const headerVal of [
        created.etag,
        `W/${created.etag}`,
        rawTag,
        `"e6-other00000", ${created.etag}`,
        `${created.etag}, "e6-another111"`,
        "*",
      ]) {
        const res = await server.fetch(
          new Request("http://localhost/api/frame/harn-frame", {
            headers: { "if-none-match": headerVal },
          })
        );
        expect(res.status).toBe(304);
      }

      // Non-matching list returns 200
      const miss = await server.fetch(
        new Request("http://localhost/api/frame/harn-frame", {
          headers: { "if-none-match": '"e6-wrong11111", "e6-wrong22222"' },
        })
      );
      expect(miss.status).toBe(200);
    });

    it("ignores empty, negative (-1), and non-finite telemetry headers without overwriting valid readings", async () => {
      const { server } = setupServer();

      // Seed valid telemetry
      const first = await server.fetch(
        new Request("http://localhost/api/frame/harn-frame", {
          headers: {
            "x-battery-percentage": "79",
            "x-battery-voltage": "4080",
            "x-ambient-temperature": "21.5",
            "x-ambient-humidity": "45.0",
            "x-firmware-version": "v2.27.0",
            "x-sleep-duration": "900",
          },
        })
      );
      expect(first.status).toBe(200);

      // Follow up with empty / invalid / USB (-1) telemetry headers
      const second = await server.fetch(
        new Request("http://localhost/api/frame/harn-frame", {
          headers: {
            "x-battery-percentage": "",
            "x-battery-voltage": "",
            "x-ambient-temperature": "",
            "x-ambient-humidity": "Infinity",
            "x-sleep-duration": "",
          },
        })
      );
      expect(second.status).toBe(200);

      const usb = await server.fetch(
        new Request("http://localhost/api/frame/harn-frame", {
          headers: {
            "x-battery-percentage": "-1",
            "x-battery-voltage": "NaN",
          },
        })
      );
      expect(usb.status).toBe(200);

      const dev = testDb.getDevice("harn-frame")!;
      expect(dev.battery_pct).toBe(79);
      expect(dev.battery_mv).toBe(4080);
      expect(dev.temperature_c).toBe(21.5);
      expect(dev.humidity_pct).toBe(45.0);
      expect(dev.sleep_duration_s).toBe(900);
      expect(dev.firmware_version).toBe("v2.27.0");
    });

    it("does not update telemetry or last_check_in on failed auth polls, and enforces per-device tokens", async () => {
      const { server } = setupServer({
        devices: "harn-frame:Harn's Frame:tok-harn,matt-frame:Matt's Frame:tok-matt",
      });

      // Wrong device token -> 401 and no telemetry written
      const crossAuth = await server.fetch(
        new Request("http://localhost/api/frame/harn-frame", {
          headers: {
            authorization: "Bearer tok-matt",
            "x-battery-percentage": "12",
          },
        })
      );
      expect(crossAuth.status).toBe(401);
      const devAfter401 = testDb.getDevice("harn-frame")!;
      expect(devAfter401.last_check_in).toBeNull();
      expect(devAfter401.battery_pct).toBeNull();

      // Correct per-device token -> 200
      const ok = await server.fetch(
        new Request("http://localhost/api/frame/harn-frame", {
          headers: { authorization: "Bearer tok-harn" },
        })
      );
      expect(ok.status).toBe(200);
    });

    it("preserves active notes across server restarts and clears removed device tokens on syncDevices", async () => {
      const { server: server1 } = setupServer({
        devices: "harn-frame:Harn's Frame:old-secret,matt-frame:Matt's Frame",
      });

      const created = await (
        await uploadNote(server1, {
          recipient: "harn-frame",
          inkDataUrl: makeSolidInkDataUrl("#2d6a3e"),
        })
      ).json();

      // Simulate restart with token removed from harn-frame config
      const { server: server2 } = setupServer({
        devices: "harn-frame:Harn's Frame,matt-frame:Matt's Frame",
      });

      // Active note preserved
      expect(testDb.getDevice("harn-frame")?.active_note_id).toBe(created.id);
      expect(testDb.getDevice("matt-frame")?.active_note_id).toBeNull();

      // Poll succeeds without old token
      const poll = await server2.fetch(new Request("http://localhost/api/frame/harn-frame"));
      expect(poll.status).toBe(200);
      expect(poll.headers.get("etag")).toBe(created.etag);
    });

    it("simulate-poll reports accurate error status for unknown devices and works with configured tokens", async () => {
      const { server } = setupServer({ token: "frame-secret" });

      const simKnown = await server.fetch(
        new Request("http://localhost/api/devices/harn-frame/simulate-poll", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ batteryPct: 81 }),
        })
      );
      expect(simKnown.status).toBe(200);
      const simKnownJson = await simKnown.json();
      expect(simKnownJson.status).toBe(200);
      expect(simKnownJson.headersSent?.authorization).toBeUndefined();
      expect(JSON.stringify(simKnownJson)).not.toContain("frame-secret");

      const simUnknown = await server.fetch(
        new Request("http://localhost/api/devices/ghost-frame/simulate-poll", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        })
      );
      expect(simUnknown.status).toBe(404);
      const simUnknownJson = await simUnknown.json();
      expect(simUnknownJson.status).toBe(404);
      expect(simUnknownJson.statusText).not.toContain("200 OK");
    });

    it("includes strict non-caching Cache-Control on frame responses", async () => {
      const { server } = setupServer();
      const res = await server.fetch(new Request("http://localhost/api/frame/harn-frame"));
      expect(res.status).toBe(200);
      const cc = res.headers.get("cache-control") || "";
      expect(cc).toContain("no-store");
      expect(cc).toContain("no-cache");
    });

    it("supports HEAD /api/frame/:deviceId with ETag, 304, auth, and empty body instead of SPA HTML fallback", async () => {
      const { server } = setupServer({ token: "head-secret" });
      const created = await (
        await uploadNote(server, {
          recipient: "harn-frame",
          inkDataUrl: makeSolidInkDataUrl("#25467a"),
        })
      ).json();

      // Unauthorized HEAD -> 401
      const unauthHead = await server.fetch(
        new Request("http://localhost/api/frame/harn-frame", { method: "HEAD" })
      );
      expect(unauthHead.status).toBe(401);

      // Authorized HEAD -> 200 image/png with ETag, Content-Length, and empty body
      const okHead = await server.fetch(
        new Request("http://localhost/api/frame/harn-frame", {
          method: "HEAD",
          headers: { authorization: "Bearer head-secret" },
        })
      );
      expect(okHead.status).toBe(200);
      expect(okHead.headers.get("content-type")).toBe("image/png");
      expect(okHead.headers.get("etag")).toBe(created.etag);
      expect(Number(okHead.headers.get("content-length"))).toBeGreaterThan(100);
      expect((await okHead.arrayBuffer()).byteLength).toBe(0);

      // Conditional HEAD -> 304 Not Modified
      const notModHead = await server.fetch(
        new Request("http://localhost/api/frame/harn-frame", {
          method: "HEAD",
          headers: {
            authorization: "Bearer head-secret",
            "if-none-match": created.etag,
          },
        })
      );
      expect(notModHead.status).toBe(304);
      expect(notModHead.headers.get("etag")).toBe(created.etag);

      // Unknown device HEAD -> 404
      const unknownHead = await server.fetch(
        new Request("http://localhost/api/frame/ghost", {
          method: "HEAD",
          headers: { authorization: "Bearer head-secret" },
        })
      );
      expect(unknownHead.status).toBe(404);
    });

    it("returns JSON 404 for unmatched /api/* routes and does not crash on static directory requests", async () => {
      const { server } = setupServer();

      const unknownApi = await server.fetch(new Request("http://localhost/api/does-not-exist"));
      expect(unknownApi.status).toBe(404);
      expect(unknownApi.headers.get("content-type")).toContain("application/json");
      expect(unknownApi.headers.get("access-control-allow-origin")).toBe("*");

      const dirReq = await server.fetch(new Request("http://localhost/assets"));
      expect(dirReq.status).toBe(200);
      await dirReq.text();
    });

    it("enforces X-Pin on simulate-poll when webPin is set and rejects malformed JSON", async () => {
      const { server } = setupServer({ token: "frame-secret", webPin: "5678" });

      // Missing PIN -> 401 and no telemetry mutation
      const noPin = await server.fetch(
        new Request("http://localhost/api/devices/harn-frame/simulate-poll", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ batteryPct: 1, firmwareVersion: "forged" }),
        })
      );
      expect(noPin.status).toBe(401);
      expect(testDb.getDevice("harn-frame")?.last_check_in).toBeNull();
      expect(testDb.getDevice("harn-frame")?.firmware_version).toBeNull();

      // Valid PIN with malformed JSON -> 400
      const badJson = await server.fetch(
        new Request("http://localhost/api/devices/harn-frame/simulate-poll", {
          method: "POST",
          headers: { "content-type": "application/json", "x-pin": "5678" },
          body: "{broken",
        })
      );
      expect(badJson.status).toBe(400);

      // Valid PIN -> 200
      const valid = await server.fetch(
        new Request("http://localhost/api/devices/harn-frame/simulate-poll", {
          method: "POST",
          headers: { "content-type": "application/json", "x-pin": "5678" },
          body: JSON.stringify({ batteryPct: 82 }),
        })
      );
      expect(valid.status).toBe(200);
      expect(testDb.getDevice("harn-frame")?.battery_pct).toBe(82);
    });

    it("prunes stale unconfigured devices on restart while keeping active notes for configured devices", async () => {
      const { server: server1 } = setupServer({
        devices: "frame-wife:Wife,frame-matt:Matt,harn-frame:Harn's Frame",
      });
      const created = await (
        await uploadNote(server1, {
          recipient: "harn-frame",
          inkDataUrl: makeSolidInkDataUrl("#2d6a3e"),
        })
      ).json();

      // Restart with renamed/reduced device list
      const { server: server2 } = setupServer({
        devices: "harn-frame:Harn's Frame,matt-frame:Matt's Frame",
      });

      const state = await (await server2.fetch(new Request("http://localhost/api/state"))).json();
      expect(state.devices.map((d: any) => d.device_id)).toEqual(["harn-frame", "matt-frame"]);

      const health = await (await server2.fetch(new Request("http://localhost/api/health"))).json();
      expect(health.devicesCount).toBe(2);
      expect(health.configuredDevices).toEqual(["harn-frame", "matt-frame"]);

      // Removed device is now 404; kept device retains its active note
      const oldDevPoll = await server2.fetch(new Request("http://localhost/api/frame/frame-wife"));
      expect(oldDevPoll.status).toBe(404);
      expect(testDb.getDevice("harn-frame")?.active_note_id).toBe(created.id);
    });

    it("serves read-only welcome preview PNG without updating last_check_in or requiring FRAME_TOKEN", async () => {
      const { server } = setupServer({ token: "frame-secret" });

      const previewRes = await server.fetch(
        new Request("http://localhost/api/devices/harn-frame/welcome.png")
      );
      expect(previewRes.status).toBe(200);
      expect(previewRes.headers.get("content-type")).toBe("image/png");
      expect((await previewRes.arrayBuffer()).byteLength).toBeGreaterThan(1000);
      expect(testDb.getDevice("harn-frame")?.last_check_in).toBeNull();
    });

    it("falls back to the note ETag if devices.active_etag is missing while active_note_id is valid", async () => {
      const { server } = setupServer();
      const created = await (
        await uploadNote(server, {
          recipient: "harn-frame",
          inkDataUrl: makeSolidInkDataUrl("#9e2a1f"),
        })
      ).json();

      testDb.db
        .prepare("UPDATE devices SET active_etag = NULL WHERE device_id = 'harn-frame'")
        .run();

      const poll = await server.fetch(new Request("http://localhost/api/frame/harn-frame"));
      expect(poll.status).toBe(200);
      expect(poll.headers.get("etag")).toBe(created.etag);
    });

    it("parseDevicesConfig preserves colons in tokens and deduplicates duplicate device IDs", () => {
      const parsedColon = parseDevicesConfig("harn-frame:Harn's Frame:tok:with:colons");
      expect(parsedColon).toHaveLength(1);
      expect(parsedColon[0].token).toBe("tok:with:colons");

      const parsedDup = parseDevicesConfig("harn-frame:Harn 1,harn-frame:Harn 2,matt-frame:Matt");
      expect(parsedDup).toHaveLength(2);
      expect(parsedDup[0].id).toBe("harn-frame");
      expect(parsedDup[0].name).toBe("Harn 2");
      expect(resolveTargetDeviceIds("harn", parsedDup)).toEqual(["harn-frame"]);
    });

    it("accepts X-Temperature and X-Humidity headers and sends Cache-Control: no-store on /api/state", async () => {
      const { server } = setupServer();
      const poll = await server.fetch(
        new Request("http://localhost/api/frame/harn-frame", {
          headers: {
            "x-temperature": "23.4",
            "x-humidity": "51.2",
            "x-firmware-version": "v2.27.0",
          },
        })
      );
      expect(poll.status).toBe(200);
      const dev = testDb.getDevice("harn-frame")!;
      expect(dev.temperature_c).toBe(23.4);
      expect(dev.humidity_pct).toBe(51.2);
      expect(dev.firmware_version).toBe("v2.27.0");

      const stateRes = await server.fetch(new Request("http://localhost/api/state"));
      expect(stateRes.status).toBe(200);
      expect(stateRes.headers.get("cache-control")).toContain("no-store");
    });

    it("emits structured audit logs for note uploads, resends, deletes, and frame polls", async () => {
      const logs: AuditLogEntry[] = [];
      const { server } = setupServer({ log: (entry) => logs.push(entry) });

      const createRes = await uploadNote(
        server,
        {
          recipient: "harn-frame",
          inkDataUrl: makeSolidInkDataUrl("#9e2a1f"),
        },
        { "x-forwarded-for": "192.168.1.42", "user-agent": "TestBrowser/1.0" }
      );
      expect(createRes.status).toBe(200);
      const created = await createRes.json();

      const poll200 = await server.fetch(
        new Request("http://localhost/api/frame/harn-frame", {
          headers: {
            "x-forwarded-for": "192.168.1.101",
            "x-firmware-version": "v2.27.0",
          },
        })
      );
      expect(poll200.status).toBe(200);

      const poll304 = await server.fetch(
        new Request("http://localhost/api/frame/harn-frame", {
          headers: {
            "x-forwarded-for": "192.168.1.101",
            "if-none-match": created.etag,
          },
        })
      );
      expect(poll304.status).toBe(304);

      const resendRes = await server.fetch(
        new Request(`http://localhost/api/notes/${created.id}/resend`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": "192.168.1.42" },
          body: JSON.stringify({ recipient: "all" }),
        })
      );
      expect(resendRes.status).toBe(200);

      const delRes = await server.fetch(
        new Request(`http://localhost/api/notes/${created.id}`, {
          method: "DELETE",
          headers: { "x-forwarded-for": "192.168.1.42" },
        })
      );
      expect(delRes.status).toBe(200);

      expect(logs.map((l) => l.event)).toEqual([
        "note.create",
        "frame.poll",
        "frame.poll",
        "note.resend",
        "note.delete",
      ]);
      expect(logs[0]).toMatchObject({
        event: "note.create",
        clientIp: "192.168.1.42",
        rawRecipient: "harn-frame",
        targetDeviceIds: ["harn-frame"],
        noteId: created.id,
        etag: created.etag,
        status: 200,
      });
      expect(logs[1]).toMatchObject({
        event: "frame.poll",
        deviceId: "harn-frame",
        clientIp: "192.168.1.101",
        firmwareVersion: "v2.27.0",
        activeNoteId: created.id,
        activeEtag: created.etag,
        status: 200,
      });
      expect(logs[2]).toMatchObject({
        event: "frame.poll",
        deviceId: "harn-frame",
        ifNoneMatch: created.etag,
        activeEtag: created.etag,
        status: 304,
      });
      expect(logs[3]).toMatchObject({
        event: "note.resend",
        noteId: created.id,
        targetDeviceIds: ["harn-frame", "matt-frame"],
        status: 200,
      });
      expect(logs[4]).toMatchObject({
        event: "note.delete",
        noteId: created.id,
        status: 200,
      });
    });
  });

  // ---------------------------------------------------------------------------
  // 7. Strict Palette Verification for Uploaded Hybrid Notes
  // ---------------------------------------------------------------------------
  describe("Uploaded Note Palette Integrity", () => {
    it("produces 100% theoretical Spectra 6 pixels across all four dither algorithms", async () => {
      const { server } = setupServer();
      const bgUrl = makeGradientBgDataUrl("#e57373", "#64b5f6");
      const inkUrl = makeSolidInkDataUrl("#1e1e1e", { x: 100, y: 100, w: 60, h: 60 });

      const theoreticalSet = new Set(
        SPECTRA_6_PALETTE.map((c) => `${c.theoretical[0]},${c.theoretical[1]},${c.theoretical[2]}`)
      );

      for (const algo of ["floyd", "atkinson", "bayer", "nearest"] as const) {
        const res = await uploadNote(server, {
          recipient: "harn-frame",
          backgroundDataUrl: bgUrl,
          inkDataUrl: inkUrl,
          ditherAlgorithm: algo,
        });
        expect(res.status).toBe(200);
        const created = await res.json();

        const poll = await server.fetch(new Request("http://localhost/api/frame/harn-frame"));
        const bytes = Buffer.from(await poll.arrayBuffer());
        const img = await loadImage(bytes);
        const c = createCanvas(WIDTH, HEIGHT);
        const ctx = c.getContext("2d");
        ctx.drawImage(img, 0, 0);
        const { data } = ctx.getImageData(0, 0, WIDTH, HEIGHT);

        for (let i = 0; i < data.length; i += 4) {
          const key = `${data[i]},${data[i + 1]},${data[i + 2]}`;
          expect(theoreticalSet.has(key)).toBe(true);
        }
        expect(created.etag).toMatch(/^"e6-[0-9a-f]{10}"$/);
      }
    });
  });
});
