const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const ROOT = __dirname;
const RETENTION_DAYS = 30;
const MAX_BODY_BYTES = 4096;
const STATIC_FILES = new Map([
  ["/", "index.html"],
  ["/index.html", "index.html"],
  ["/styles.css", "styles.css"],
  ["/script.js", "script.js"],
  ["/fr/index.html", "fr/index.html"],
  ["/sw/index.html", "sw/index.html"],
  ["/es/index.html", "es/index.html"],
  ["/ar/index.html", "ar/index.html"],
  ["/ln/index.html", "ln/index.html"],
  ["/lua/index.html", "lua/index.html"]
]);
const MIME_TYPES = new Map([
  [".css", "text/css; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"]
]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readConfig(env = process.env) {
  const encryptionKey = env.APPOINTMENT_DATA_KEY;
  const adminToken = env.APPOINTMENT_ADMIN_TOKEN;

  if (!/^[0-9a-f]{64}$/i.test(encryptionKey || "")) {
    throw new Error("APPOINTMENT_DATA_KEY must be a 64-character hexadecimal key.");
  }
  if (!adminToken || Buffer.byteLength(adminToken) < 32) {
    throw new Error("APPOINTMENT_ADMIN_TOKEN must contain at least 32 bytes.");
  }
  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be an integer between 1 and 65535.");
  }

  return {
    adminToken,
    databasePath: env.APPOINTMENTS_DB_PATH || path.join(ROOT, "data", "appointment-requests.sqlite"),
    encryptionKey: Buffer.from(encryptionKey, "hex"),
    host: env.HOST || "127.0.0.1",
    port,
    trustProxy: env.TRUST_PROXY === "true",
    requestIntakeEnabled: env.APPOINTMENT_REQUESTS_ENABLED === "true"
  };
}

function encryptPayload(payload, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map((part) => part.toString("base64url")).join(".");
}

function decryptPayload(value, key) {
  const [ivPart, tagPart, ciphertextPart] = value.split(".");
  if (!ivPart || !tagPart || !ciphertextPart) {
    throw new Error("Stored appointment request has an invalid encrypted payload.");
  }

  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivPart, "base64url"));
  decipher.setAuthTag(Buffer.from(tagPart, "base64url"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(ciphertextPart, "base64url")),
    decipher.final()
  ]);
  return JSON.parse(plaintext.toString("utf8"));
}

function createRateLimiter({ limit = 5, windowMs = 60_000 } = {}) {
  const attemptsByAddress = new Map();

  return (address) => {
    const now = Date.now();
    const attempts = (attemptsByAddress.get(address) || []).filter((time) => now - time < windowMs);
    if (attempts.length >= limit) {
      attemptsByAddress.set(address, attempts);
      return false;
    }

    attempts.push(now);
    attemptsByAddress.set(address, attempts);
    if (attemptsByAddress.size > 2000) {
      for (const [key, values] of attemptsByAddress) {
        if (values.every((time) => now - time >= windowMs)) {
          attemptsByAddress.delete(key);
        }
      }
    }
    return true;
  };
}

async function readJsonBody(request) {
  const contentType = (request.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    throw new HttpError(415, "Send the request as JSON.");
  }

  const declaredLength = Number(request.headers["content-length"] || 0);
  if (declaredLength > MAX_BODY_BYTES) {
    throw new HttpError(413, "The request is too large.");
  }

  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) {
      throw new HttpError(413, "The request is too large.");
    }
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new HttpError(400, "The request body is not valid JSON.");
    }
    throw error;
  }
}

function cleanText(value, field, { min = 1, max }) {
  if (typeof value !== "string") {
    throw new HttpError(400, `${field} is required.`);
  }
  const cleaned = value.trim();
  if (cleaned.length < min || cleaned.length > max || /[\u0000-\u001f\u007f]/u.test(cleaned)) {
    throw new HttpError(400, `${field} is invalid.`);
  }
  return cleaned;
}

function validateAppointmentRequest(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HttpError(400, "The request body must be an object.");
  }

  const allowedFields = new Set([
    "fullName",
    "email",
    "phone",
    "region",
    "preferredMode",
    "consent",
    "website"
  ]);
  if (Object.keys(input).some((field) => !allowedFields.has(field))) {
    throw new HttpError(400, "Only the listed contact and scheduling fields are accepted.");
  }
  if (typeof input.website === "string" && input.website.trim()) {
    throw new HttpError(400, "The request could not be accepted.");
  }
  if (input.consent !== true) {
    throw new HttpError(400, "Consent is required.");
  }

  const fullName = cleanText(input.fullName, "Full name", { min: 2, max: 100 });
  const region = cleanText(input.region, "Region", { min: 2, max: 100 });
  if ((input.email !== undefined && typeof input.email !== "string") ||
      (input.phone !== undefined && typeof input.phone !== "string")) {
    throw new HttpError(400, "Contact details must be text.");
  }
  const email = (input.email || "").trim();
  const phone = (input.phone || "").trim();

  if (!email && !phone) {
    throw new HttpError(400, "Provide an email address or phone number.");
  }
  if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email))) {
    throw new HttpError(400, "The email address is invalid.");
  }
  if (phone) {
    const digitCount = (phone.match(/\d/gu) || []).length;
    if (!/^[+()\d.\-\s]+$/u.test(phone) || digitCount < 7 || digitCount > 20) {
      throw new HttpError(400, "The phone number is invalid.");
    }
  }
  if (!["video", "phone", "either"].includes(input.preferredMode)) {
    throw new HttpError(400, "Choose a valid appointment type.");
  }

  return { fullName, email, phone, region, preferredMode: input.preferredMode };
}

function sendJson(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

function setSecurityHeaders(response) {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  response.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
  );
}

function serveStatic(request, response, pathname) {
  const relativePath = STATIC_FILES.get(pathname);
  if (!relativePath) {
    sendJson(response, 404, { error: "Not found." });
    return;
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" });
    response.end();
    return;
  }

  const filePath = path.join(ROOT, relativePath);
  let content;
  try {
    content = fs.readFileSync(filePath);
  } catch (error) {
    if (error.code === "ENOENT") {
      sendJson(response, 404, { error: "Not found." });
      return;
    }
    throw error;
  }

  response.writeHead(200, {
    "Content-Type": MIME_TYPES.get(path.extname(filePath)),
    "Cache-Control": "no-store"
  });
  response.end(request.method === "HEAD" ? undefined : content);
}

function createApp({
  adminToken,
  databasePath,
  encryptionKey,
  requestIntakeEnabled = false,
  trustProxy = false
}) {
  if (!Buffer.isBuffer(encryptionKey) || encryptionKey.length !== 32) {
    throw new Error("A 32-byte appointment data encryption key is required.");
  }
  if (typeof adminToken !== "string" || Buffer.byteLength(adminToken) < 32) {
    throw new Error("An appointment administrator token of at least 32 bytes is required.");
  }

  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE IF NOT EXISTS appointment_requests (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      status TEXT NOT NULL,
      encrypted_payload TEXT NOT NULL
    )
  `);
  const deleteExpiredRequests = database.prepare("DELETE FROM appointment_requests WHERE created_at < ?");
  const purgeExpiredRequests = () => {
    const retentionCutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
    deleteExpiredRequests.run(retentionCutoff);
  };
  purgeExpiredRequests();
  const cleanupTimer = setInterval(() => {
    try {
      purgeExpiredRequests();
    } catch (error) {
      console.error("Appointment request retention cleanup failed.", error);
    }
  }, 60 * 60 * 1000);
  cleanupTimer.unref();

  const insertRequest = database.prepare(
    "INSERT INTO appointment_requests (id, created_at, status, encrypted_payload) VALUES (?, ?, ?, ?)"
  );
  const rateLimit = createRateLimiter();
  const expectedAdminToken = Buffer.from(adminToken);

  const server = http.createServer((request, response) => {
    setSecurityHeaders(response);
    response.setHeader("Cache-Control", "no-store");

    const handleRequest = async () => {
      const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);

      if (url.pathname === "/api/status" && request.method === "GET") {
        sendJson(response, 200, { requestIntakeEnabled });
        return;
      }

      if (url.pathname === "/api/appointment-requests" && request.method === "POST") {
        if (!requestIntakeEnabled) {
          sendJson(response, 503, { error: "Online appointment requests are not open." });
          return;
        }
        const forwardedAddress = trustProxy ? request.headers["x-real-ip"] : "";
        const clientAddress = typeof forwardedAddress === "string" && forwardedAddress.trim()
          ? forwardedAddress.trim()
          : request.socket.remoteAddress || "unknown";
        if (!rateLimit(clientAddress)) {
          sendJson(response, 429, { error: "Too many requests. Try again later." });
          return;
        }

        const input = validateAppointmentRequest(await readJsonBody(request));
        const id = crypto.randomUUID();
        const createdAt = new Date().toISOString();
        const storedPayload = {
          ...input,
          consent: true,
          consentAt: createdAt,
          consentVersion: "appointment-request-v1"
        };
        insertRequest.run(id, createdAt, "pending_review", encryptPayload(storedPayload, encryptionKey));
        sendJson(response, 201, { id, status: "pending_review" });
        return;
      }

      if (url.pathname === "/api/admin/appointment-requests" && request.method === "GET") {
        const authHeader = request.headers.authorization || "";
        const suppliedToken = authHeader.startsWith("Bearer ") ? Buffer.from(authHeader.slice(7)) : Buffer.alloc(0);
        if (suppliedToken.length !== expectedAdminToken.length || !crypto.timingSafeEqual(suppliedToken, expectedAdminToken)) {
          sendJson(response, 401, { error: "Unauthorized." });
          return;
        }

        const limitValue = url.searchParams.get("limit") || "50";
        const limit = Number(limitValue);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
          sendJson(response, 400, { error: "Limit must be between 1 and 100." });
          return;
        }

        purgeExpiredRequests();
        const rows = database.prepare(
          "SELECT id, created_at, status, encrypted_payload FROM appointment_requests ORDER BY created_at DESC LIMIT ?"
        ).all(limit);
        const requests = rows.map((row) => ({
          id: row.id,
          createdAt: row.created_at,
          status: row.status,
          ...decryptPayload(row.encrypted_payload, encryptionKey)
        }));
        sendJson(response, 200, { requests });
        return;
      }

      const deleteMatch = url.pathname.match(/^\/api\/admin\/appointment-requests\/([0-9a-f-]{36})$/iu);
      if (deleteMatch && request.method === "DELETE") {
        const authHeader = request.headers.authorization || "";
        const suppliedToken = authHeader.startsWith("Bearer ") ? Buffer.from(authHeader.slice(7)) : Buffer.alloc(0);
        if (suppliedToken.length !== expectedAdminToken.length || !crypto.timingSafeEqual(suppliedToken, expectedAdminToken)) {
          sendJson(response, 401, { error: "Unauthorized." });
          return;
        }
        const result = database.prepare("DELETE FROM appointment_requests WHERE id = ?").run(deleteMatch[1]);
        if (result.changes === 0) {
          sendJson(response, 404, { error: "Request not found." });
          return;
        }
        sendJson(response, 200, { deleted: true });
        return;
      }

      serveStatic(request, response, url.pathname);
    };

    handleRequest().catch((error) => {
      if (error instanceof HttpError) {
        sendJson(response, error.status, { error: error.message });
        return;
      }
      console.error("Request handling failed.", error);
      if (!response.headersSent) {
        sendJson(response, 500, { error: "The request could not be processed." });
      } else {
        response.destroy();
      }
    });
  });

  server.once("close", () => {
    clearInterval(cleanupTimer);
    database.close();
  });
  return server;
}

if (require.main === module) {
  try {
    const config = readConfig();
    const server = createApp(config);
    server.listen(config.port, config.host, () => {
      console.log(`Ngandu site listening on http://${config.host}:${config.port}`);
      console.log(`Appointment intake enabled: ${config.requestIntakeEnabled}`);
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { createApp, readConfig, validateAppointmentRequest };
