const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { createApp, readConfig, validateAppointmentRequest } = require("../server");

const adminToken = "test-admin-token-should-be-at-least-32-bytes-long";
const encryptionKey = crypto.randomBytes(32);
const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "ngandu-telemedicine-"));
const databasePath = path.join(tempDirectory, "requests.sqlite");
let server;
let baseUrl;

before(async () => {
  server = createApp({
    adminToken,
    databasePath,
    encryptionKey,
    requestIntakeEnabled: true,
    trustProxy: true
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  fs.rmSync(tempDirectory, { recursive: true, force: true });
});

test("requires strong server secrets", () => {
  assert.throws(() => readConfig({}), /APPOINTMENT_DATA_KEY/);
  const validConfig = {
    APPOINTMENT_DATA_KEY: "a".repeat(64),
    APPOINTMENT_ADMIN_TOKEN: adminToken
  };
  assert.equal(readConfig(validConfig).trustProxy, false);
  assert.equal(readConfig({ ...validConfig, TRUST_PROXY: "true" }).trustProxy, true);
  assert.throws(() => validateAppointmentRequest({
    fullName: "Alex Doe",
    email: "",
    phone: "",
    region: "Ngandu",
    preferredMode: "video",
    consent: true
  }), /email address or phone number/);
});

test("stores valid requests encrypted and exposes them only to an authorized admin", async () => {
  const response = await fetch(`${baseUrl}/api/appointment-requests`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      fullName: "Alex Doe",
      email: "alex@example.test",
      phone: "",
      region: "Ngandu",
      preferredMode: "video",
      consent: true,
      website: ""
    })
  });
  assert.equal(response.status, 201);
  const created = await response.json();
  assert.equal(created.status, "pending_review");
  assert.match(created.id, /^[0-9a-f-]{36}$/u);

  const database = new (require("node:sqlite").DatabaseSync)(databasePath);
  try {
    const storedPayload = database.prepare("SELECT encrypted_payload FROM appointment_requests WHERE id = ?").get(created.id).encrypted_payload;
    assert.equal(storedPayload.includes("alex@example.test"), false);
  } finally {
    database.close();
  }

  const denied = await fetch(`${baseUrl}/api/admin/appointment-requests`);
  assert.equal(denied.status, 401);

  const adminResponse = await fetch(`${baseUrl}/api/admin/appointment-requests`, {
    headers: { authorization: `Bearer ${adminToken}` }
  });
  assert.equal(adminResponse.status, 200);
  const adminData = await adminResponse.json();
  assert.equal(adminData.requests.length, 1);
  assert.equal(adminData.requests[0].email, "alex@example.test");
  assert.equal(adminData.requests[0].status, "pending_review");
  assert.equal(adminData.requests[0].consent, true);
  assert.equal(adminData.requests[0].consentVersion, "appointment-request-v1");
});

test("rejects health information and requests without consent", async () => {
  const withoutConsent = await fetch(`${baseUrl}/api/appointment-requests`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      fullName: "Alex Doe",
      email: "alex@example.test",
      phone: "",
      region: "Ngandu",
      preferredMode: "video",
      consent: false,
      website: ""
    })
  });
  assert.equal(withoutConsent.status, 400);

  const withMedicalDetails = await fetch(`${baseUrl}/api/appointment-requests`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      fullName: "Alex Doe",
      email: "alex@example.test",
      phone: "",
      region: "Ngandu",
      preferredMode: "video",
      consent: true,
      symptoms: "not accepted"
    })
  });
  assert.equal(withMedicalDetails.status, 400);
});

test("deletes requests through the protected admin endpoint", async () => {
  const adminResponse = await fetch(`${baseUrl}/api/admin/appointment-requests`, {
    headers: { authorization: `Bearer ${adminToken}` }
  });
  const [{ id }] = (await adminResponse.json()).requests;
  const response = await fetch(`${baseUrl}/api/admin/appointment-requests/${id}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${adminToken}` }
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { deleted: true });
});

test("serves the site without exposing server files", async () => {
  const pageResponse = await fetch(baseUrl);
  assert.equal(pageResponse.status, 200);
  assert.match(await pageResponse.text(), /Ngandu University Telemedicine Hospital/u);

  const serverSource = await fetch(`${baseUrl}/server.js`);
  assert.equal(serverSource.status, 404);
});

test("keeps appointment intake closed unless explicitly enabled", async (t) => {
  const disabledServer = createApp({
    adminToken,
    databasePath: path.join(tempDirectory, "disabled.sqlite"),
    encryptionKey,
    requestIntakeEnabled: false
  });
  await new Promise((resolve, reject) => {
    disabledServer.once("error", reject);
    disabledServer.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => disabledServer.close(resolve)));

  const disabledUrl = `http://127.0.0.1:${disabledServer.address().port}`;
  const statusResponse = await fetch(`${disabledUrl}/api/status`);
  assert.deepEqual(await statusResponse.json(), { requestIntakeEnabled: false });
  const submission = await fetch(`${disabledUrl}/api/appointment-requests`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      fullName: "Alex Doe",
      email: "alex@example.test",
      phone: "",
      region: "Ngandu",
      preferredMode: "video",
      consent: true
    })
  });
  assert.equal(submission.status, 503);
});

test("uses the trusted proxy client address for appointment rate limiting", async () => {
  const submit = (clientAddress) => fetch(`${baseUrl}/api/appointment-requests`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-real-ip": clientAddress
    },
    body: JSON.stringify({
      fullName: "Alex Doe",
      email: "alex@example.test",
      phone: "",
      region: "Ngandu",
      preferredMode: "video",
      consent: true
    })
  });

  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.equal((await submit("198.51.100.10")).status, 201);
  }
  assert.equal((await submit("198.51.100.10")).status, 429);
  assert.equal((await submit("198.51.100.11")).status, 201);
});
