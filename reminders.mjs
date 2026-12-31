// Daily job: WhatsApp reminders for monthly passes. Never log names or numbers (public logs).
import { createSign } from "node:crypto";

const { FIREBASE_SERVICE_ACCOUNT, WHATSAPP_TOKEN, WHATSAPP_PHONE_ID, DRY_RUN } = process.env;
const TEMPLATE = process.env.WHATSAPP_TEMPLATE || "pass_expiry";
const LANG = process.env.WHATSAPP_LANG || "en";
const GRAPH = process.env.WHATSAPP_API_VERSION || "v23.0";

const sa = JSON.parse(FIREBASE_SERVICE_ACCOUNT);
const b64 = o => Buffer.from(JSON.stringify(o)).toString("base64url");
const now = Math.floor(Date.now() / 1000);
const unsigned = b64({ alg: "RS256", typ: "JWT" }) + "." + b64({
  iss: sa.client_email, scope: "https://www.googleapis.com/auth/datastore",
  aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600
});
const jwt = unsigned + "." + createSign("RSA-SHA256").update(unsigned).sign(sa.private_key, "base64url");

async function call(url, opts) {
  const r = await fetch(url, opts);
  if (!r.ok) throw new Error(`HTTP ${r.status} from ${new URL(url).host}: ${(await r.json().catch(() => ({}))).error?.code ?? ""}`);
  return r.json();
}
const { access_token } = await call("https://oauth2.googleapis.com/token", {
  method: "POST",
  body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt })
});
const auth = { Authorization: "Bearer " + access_token };
const base = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents`;

const passes = [];
let page = "";
do {
  const res = await call(`${base}/passes?pageSize=300${page ? "&pageToken=" + page : ""}`, { headers: auth });
  for (const d of res.documents || []) {
    const p = { name: d.name };
    for (const [k, v] of Object.entries(d.fields || {})) p[k] = Object.values(v)[0];
    passes.push(p);
  }
  page = res.nextPageToken;
} while (page);

const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
let sent = 0, failed = 0;
for (const p of passes) {
  const left = Math.round((Date.parse(p.end) - Date.parse(today)) / 86400000);
  if (!p.consent || !/^\d{10}$/.test(p.phone) || !(left >= 0 && left <= 7)) continue;
  if (passes.some(q => q.vehicle === p.vehicle && q.end > p.end)) continue; // already renewed
  // One reminder in the week before, one on the last two days
  const key = p.end + (left <= 1 ? "|final" : "|week");
  if (p.remindedFor === key) continue;
  if (DRY_RUN) { sent++; continue; }
  try {
    const date = new Date(p.end + "T00:00:00Z").toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
    await call(`https://graph.facebook.com/${GRAPH}/${WHATSAPP_PHONE_ID}/messages`, {
      method: "POST",
      headers: { Authorization: "Bearer " + WHATSAPP_TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify({
        messaging_product: "whatsapp", to: "91" + p.phone, type: "template",
        template: { name: TEMPLATE, language: { code: LANG }, components: [{ type: "body",
          parameters: [p.owner, p.vehicle, date].map(text => ({ type: "text", text: String(text) })) }] }
      })
    });
    await call(`https://firestore.googleapis.com/v1/${p.name}?updateMask.fieldPaths=remindedFor`, {
      method: "PATCH", headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ fields: { remindedFor: { stringValue: key } } })
    });
    sent++;
  } catch (e) { failed++; console.error(e.message); }
}
console.log(`${DRY_RUN ? "Would send" : "Sent"}: ${sent}, failed: ${failed}`);
if (failed) process.exitCode = 1;
