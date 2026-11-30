// Owner sign-in by email approval (no password).
// POST /api/agent/email-signin           {email}            -> {ok, request}   emails an "Approve sign-in" link to OWNER_EMAIL
// POST /api/agent/email-signin/status    {request}          -> {ok, status, token?}   the waiting browser polls this
// POST /api/agent/email-signin/approve   {code, check?}     -> {ok, token?}   the button in the email's page approves it
// Links expire after 10 minutes and work once. Needs OWNER_EMAIL and RESEND_API_KEY in Netlify.
import { json, db, settings, body, ipOf, limit, tooMany, issue, users, ipAllowed, rid, str, htmlEsc, emailSignIn, ownerEmail, TOKEN_RE } from "../lib/common.mjs";

const TTL = 10 * 60000;
const key = (r) => `signin/${r}`, codeKey = (c) => `signin-code/${c}`;

function device(ua) {
  const u = String(ua || "");
  const os = /iPhone/.test(u) ? "iPhone" : /iPad/.test(u) ? "iPad" : /Android/.test(u) ? "Android" : /Mac OS X/.test(u) ? "Mac" : /Windows/.test(u) ? "Windows" : /Linux/.test(u) ? "Linux" : "Unknown device";
  const br = /Edg\//.test(u) ? "Edge" : /Chrome\//.test(u) ? "Chrome" : /Firefox\//.test(u) ? "Firefox" : /Safari\//.test(u) ? "Safari" : "browser";
  return `${br} on ${os}`;
}

export default async (req, context) => {
  if (req.method !== "POST") return json({ ok: false }, 405);
  const cfg = settings(), store = db(), ip = ipOf(req, context), u = new URL(req.url);
  if (!ipAllowed(ip)) return json({ ok: false, error: "unauthorized" }, 401);
  if (!emailSignIn(cfg)) return json({ ok: false, error: "not_configured", detail: "Email sign-in isn't set up yet. Add OWNER_EMAIL and RESEND_API_KEY in Netlify." }, 503);
  const b = (await body(req, 2048)) || {};
  const owner = () => users(cfg).find((x) => x.role === "admin");

  /* the waiting browser checks whether the email link was approved */
  if (u.pathname.endsWith("/status")) {
    const r = str(b.request, 40);
    if (!TOKEN_RE.test(r)) return json({ ok: false, error: "bad_request" }, 400);
    if (!(await limit(store, "signin-poll", ip, 400, 600))) return tooMany();
    const s = await store.get(key(r), { type: "json" });
    if (!s || s.exp < Date.now()) return json({ ok: true, status: "expired" });
    if (!s.approved) return json({ ok: true, status: "waiting" });
    await store.delete(key(r)).catch(() => {});
    const o = owner(); if (!o) return json({ ok: true, status: "expired" });
    await store.setJSON(`audit/${Date.now()}-${rid(3)}`, { t: new Date().toISOString(), type: "login", method: "email", user: o.id, ip, ua: str(req.headers.get("user-agent"), 200) });
    return json({ ok: true, status: "approved", token: issue(cfg, o) });
  }

  /* the page opened from the email shows the request, then approves it */
  if (u.pathname.endsWith("/approve")) {
    const c = str(b.code, 40);
    if (!TOKEN_RE.test(c)) return json({ ok: false, error: "bad_request" }, 400);
    if (!(await limit(store, "signin-approve", ip, 30, 600))) return tooMany();
    const r = await store.get(codeKey(c), { type: "text" });
    const s = r && (await store.get(key(r), { type: "json" }));
    if (!s || s.exp < Date.now() || s.approved) return json({ ok: false, error: "expired" }, 410);
    if (b.check) return json({ ok: true, device: s.device, ip: s.ip, at: s.t });
    s.approved = true; s.approved_ip = ip;
    await store.setJSON(key(r), s);
    await store.delete(codeKey(c)).catch(() => {});
    return json({ ok: true });
  }

  /* request a sign-in email */
  const email = str(b.email, 120).toLowerCase();
  if (!email || !email.includes("@")) return json({ ok: false, error: "bad_email" }, 400);
  if (!(await limit(store, "signin-ip", ip, 8, 900)) || !(await limit(store, "signin-mail", "owner", 20, 3600))) return tooMany();
  const request = rid(16);
  if (email !== ownerEmail()) {   // same answer either way, so this page can't be used to discover the owner's address
    await store.setJSON(key(request), { exp: Date.now() + TTL, t: new Date().toISOString(), approved: false, decoy: true });
    await new Promise((r) => setTimeout(r, 300 + Math.random() * 400));
    return json({ ok: true, request });
  }
  const code = rid(16), ua = str(req.headers.get("user-agent"), 300), dev = device(ua), when = new Date();
  await store.setJSON(key(request), { exp: Date.now() + TTL, t: when.toISOString(), ip, device: dev, approved: false });
  await store.set(codeKey(code), request);
  const site = (cfg.siteUrl || u.origin).replace(/\/$/, "");
  const link = `${site}/crm/#approve=${code}`;
  const time = when.toLocaleString("en-US", { timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short" }) + " ET";
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#0f1b2d;max-width:520px">
    <p style="font-size:18px;font-weight:bold;margin:0 0 12px">Approve your Mr. Marketplace CRM sign-in</p>
    <p>Someone asked to sign in to the CRM as ${htmlEsc(ownerEmail())}.</p>
    <p style="background:#f2f5f9;border-radius:8px;padding:12px 14px;margin:14px 0">Device: ${htmlEsc(dev)}<br>Time: ${htmlEsc(time)}<br>IP address: ${htmlEsc(ip)}</p>
    <p><a href="${htmlEsc(link)}" style="display:inline-block;background:#0b1f3a;color:#fff;padding:13px 22px;border-radius:8px;text-decoration:none;font-weight:bold">Review and approve</a></p>
    <p style="font-size:13px;color:#56657a">This link works once and expires in 10 minutes. If this wasn't you, ignore this email and nobody gets in.</p></div>`;
  const text = `Approve your Mr. Marketplace CRM sign-in\n\nDevice: ${dev}\nTime: ${time}\nIP address: ${ip}\n\nReview and approve: ${link}\n\nThis link works once and expires in 10 minutes. If this wasn't you, ignore this email.`;
  const sent = await fetch("https://api.resend.com/emails", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${cfg.resendKey}` },
    body: JSON.stringify({ from: cfg.alertFrom, to: [ownerEmail()], subject: "Approve your Mr. Marketplace CRM sign-in", html, text }) }).then((r) => r.ok).catch(() => false);
  if (!sent) return json({ ok: false, error: "email_failed", detail: "The sign-in email couldn't be sent. Check RESEND_API_KEY and ALERT_FROM in Netlify." }, 502);
  return json({ ok: true, request });
};
export const config = { path: ["/api/agent/email-signin", "/api/agent/email-signin/status", "/api/agent/email-signin/approve"] };
