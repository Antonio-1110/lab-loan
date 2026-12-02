// Lab Equipment Loan — Cloudflare Worker API.
// Static front end is served from ./public by the ASSETS binding; only /api/* reaches this code.

import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from "@simplewebauthn/server";

// ---------- small helpers ----------
const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
  });
const fail = (msg, status = 400, extra) => json({ error: msg }, status, extra);

const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const isDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s));
const str = (v, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const email = (v) => str(v, 254).toLowerCase();
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const int = (v, d) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : d);

async function body(req) {
  try {
    return await req.json();
  } catch {
    return {};
  }
}

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const randomHex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");
const sixDigits = () => String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
async function sha256(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function pbkdf2(pin, saltHex) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
  const salt = Uint8Array.from(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  // modest iteration count: the free Workers plan allows ~10 ms CPU per request; lockouts stop online guessing
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 20000 }, key, 256);
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const PIN_RE = /^\d{4,6}$/;

// ---------- Singapore time, opening hours, quotas ----------
const SGT_OFFSET = 8 * 3600e3; // Singapore has no daylight saving
const sgNow = () => new Date(Date.now() + SGT_OFFSET); // read with getUTC*()
const sgToday = () => sgNow().toISOString().slice(0, 10);
const sgDayStartUtcIso = () => new Date(Date.parse(sgToday() + "T00:00:00Z") - SGT_OFFSET).toISOString().replace(/\.\d{3}Z$/, "Z");

function hours(env) {
  const parse = (s, d) => {
    const m = String(s || d).match(/^(\d{1,2}):(\d{2})$/);
    return m ? +m[1] * 60 + +m[2] : parse(d, d);
  };
  const open = parse(env.OPEN_TIME, "08:00"), close = parse(env.CLOSE_TIME, "20:00");
  const t = sgNow(), mins = t.getUTCHours() * 60 + t.getUTCMinutes();
  const fmt = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  return { open: fmt(open), close: fmt(close), isOpen: mins >= open && mins < close };
}
function closedResponse(env) {
  const h = hours(env);
  return h.isOpen ? null : fail(`The loan system takes new submissions from ${h.open} to ${h.close} (Singapore time). You can still view your loans.`, 403);
}
const limits = (env) => ({
  pendingLoans: int(env.MAX_PENDING_LOANS, 2),
  loansPerDay: int(env.MAX_LOANS_PER_DAY, 5),
  requestsPerDay: int(env.MAX_REQUESTS_PER_DAY, 5),
  projects: int(env.MAX_PROJECTS, 10),
  itemsPerLoan: int(env.MAX_ITEMS_PER_LOAN, 20),
  pinTries: 5,
  lockMinutes: 15,
});

// Per-IP burst limits via Cloudflare's Rate Limiting binding (skipped if the binding isn't configured).
async function ipLimited(req, binding) {
  if (!binding) return false;
  const ip = req.headers.get("cf-connecting-ip") || "local";
  const { success } = await binding.limit({ key: ip });
  return !success;
}
const tooMany = () => fail("Too many requests. Please wait a minute and try again.", 429, { "retry-after": "60" });

function newLoanId() {
  const ymd = sgToday().slice(2).replace(/-/g, "");
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const rnd = crypto.getRandomValues(new Uint8Array(4));
  return `L-${ymd}-${[...rnd].map((b) => alphabet[b % alphabet.length]).join("")}`;
}

// ---------- students ----------
const NUS_STUDENT = /^[a-z0-9._%+-]+@u\.nus\.edu$/;
const MATRIC = /^A\d{7}[A-Z]$/;
const STUDENT_SESSION_TTL = 90 * 24 * 3600e3;

async function newStudentSession(env, studentId) {
  const token = randomHex(32);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM student_sessions WHERE expires_at < ?").bind(Date.now()),
    env.DB.prepare("INSERT INTO student_sessions (token_hash, student_id, expires_at) VALUES (?,?,?)").bind(await sha256(token), studentId, Date.now() + STUDENT_SESSION_TTL),
  ]);
  return token;
}
async function studentAuth(req, env) {
  const tok = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!tok) return null;
  return env.DB.prepare(
    "SELECT s.* FROM student_sessions x JOIN students s ON s.id = x.student_id WHERE x.token_hash = ? AND x.expires_at > ?"
  ).bind(await sha256(tok), Date.now()).first();
}
const notSignedIn = () => fail("Please sign in again.", 401);
const publicStudent = (s, hasPasskey) => ({
  email: s.email, name: s.name, matric: s.matric, verified: !!s.verified_at, hasPasskey: !!hasPasskey,
});
const countPasskeys = async (env, id) => (await env.DB.prepare("SELECT COUNT(*) n FROM passkeys WHERE student_id = ?").bind(id).first()).n;

// ---------- technicians: allow-list + emailed one-time code ----------
// TECHNICIANS = "Siti Rahman <siti@nus.edu.sg>, Ali <ali@nus.edu.sg>"
function technicians(env) {
  const out = {};
  for (const part of String(env.TECHNICIANS || "").split(/[,;\n]/)) {
    const m = part.trim().match(/^(?:(.*?)\s*<\s*)?([^<>\s]+@[^<>\s]+)\s*>?$/);
    if (m) out[m[2].toLowerCase()] = (m[1] || m[2].split("@")[0]).trim();
  }
  return out;
}
const CODE_TTL = 10 * 60 * 1000, RESEND_GAP = 60 * 1000, TECH_SESSION_TTL = 12 * 3600 * 1000, MAX_TRIES = 5;

async function sendCode(env, to, name, code) {
  const labName = env.LAB_NAME || "Lab Equipment Loan";
  if (env.BREVO_API_KEY && env.MAIL_FROM) {
    const r = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": env.BREVO_API_KEY, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        sender: { email: env.MAIL_FROM, name: labName },
        to: [{ email: to, name }],
        subject: `${code} is your ${labName} counter code`,
        textContent: `Hi ${name},\n\nYour sign-in code for the ${labName} counter is ${code}.\nIt expires in 10 minutes. If you didn't ask for it, ignore this email.`,
      }),
    });
    if (!r.ok) throw new Error(`Couldn't send the email (${r.status}). Check BREVO_API_KEY and MAIL_FROM.`);
    return { sent: true };
  }
  if (env.DEV_SHOW_CODE === "1") return { sent: false, devCode: code }; // local testing only
  throw new Error("Email sending isn't set up (BREVO_API_KEY / MAIL_FROM missing).");
}

async function techCheck(req, env) {
  const tok = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!tok) return { error: "Sign in to the counter." };
  const row = await env.DB.prepare("SELECT * FROM tech_sessions WHERE token_hash = ?").bind(await sha256(tok)).first();
  if (!row || row.expires_at < Date.now()) return { error: "Your counter session expired. Sign in again." };
  if (!technicians(env)[row.email]) return { error: "You're no longer on the technician list." };
  return { name: row.name, email: row.email };
}

// ---------- loan shaping ----------
async function loadLoans(env, where, binds) {
  const loans = (await env.DB.prepare(`SELECT * FROM loans WHERE ${where} ORDER BY created_at DESC`).bind(...binds).all()).results;
  if (!loans.length) return [];
  const ids = loans.map((l) => l.id);
  const ph = ids.map(() => "?").join(",");
  const items = (await env.DB.prepare(`SELECT * FROM items WHERE loan_id IN (${ph}) ORDER BY id`).bind(...ids).all()).results;
  const byLoan = {};
  for (const it of items) (byLoan[it.loan_id] ||= []).push(it);
  const emails = [...new Set(loans.map((l) => l.student_email))];
  const verified = {};
  if (emails.length) {
    const rows = (await env.DB.prepare(`SELECT email, verified_at FROM students WHERE email IN (${emails.map(() => "?").join(",")})`).bind(...emails).all()).results;
    for (const r of rows) verified[r.email] = !!r.verified_at;
  }
  return loans.map((l) => {
    const its = byLoan[l.id] || [];
    return { ...l, items: its, status: loanStatus(its), student_verified: !!verified[l.student_email] };
  });
}

// One summary status per loan, derived from its item rows.
function loanStatus(items) {
  const s = new Set(items.map((i) => i.status));
  if (s.has("Pending")) return "Pending";
  if (s.has("Issued")) return "Issued";
  if (s.size === 1) return [...s][0];
  if (s.has("Lost")) return "Lost";
  if (s.has("Damaged")) return "Damaged";
  if (s.has("Returned")) return "Returned";
  return "Rejected";
}

// ---------- routes ----------
const AUTH_PATHS = new Set([
  "/api/students/lookup", "/api/students/register", "/api/students/login", "/api/students/setup",
  "/api/passkeys/login/options", "/api/passkeys/login/verify", "/api/tech/login/start", "/api/tech/login/verify",
]);

async function route(req, env, url) {
  const p = url.pathname.replace(/\/+$/, "");
  const m = req.method;
  let match;

  // per-IP burst limits: a general one for everything, a stricter one for sign-in endpoints
  if (await ipLimited(req, env.RL_API)) return tooMany();
  if (AUTH_PATHS.has(p) && (await ipLimited(req, env.RL_AUTH))) return tooMany();

  if (p === "/api/config" && m === "GET") {
    return json({ semesterEnd: env.SEMESTER_END || "", labName: env.LAB_NAME || "Lab Equipment Loan", hours: hours(env), limits: limits(env) });
  }

  // ===== student sign-in =====
  if (p === "/api/students/lookup" && m === "POST") {
    const e = email((await body(req)).email);
    if (!NUS_STUDENT.test(e)) return fail("Use your NUS student email, e.g. e0123456@u.nus.edu.");
    const st = await env.DB.prepare("SELECT * FROM students WHERE email = ?").bind(e).first();
    if (!st) return json({ registered: false });
    const pk = await countPasskeys(env, st.id);
    return json({ registered: true, hasPin: !!st.pin_hash, hasPasskey: pk > 0, needsSetup: !st.pin_hash && !pk });
  }

  if (p === "/api/students/register" && m === "POST") {
    const closed = closedResponse(env);
    if (closed) return closed;
    const b = await body(req);
    const e = email(b.email);
    const name = str(b.name, 80).replace(/\s+/g, " ");
    const matric = str(b.matric, 12).toUpperCase().replace(/\s/g, "");
    const pin = str(b.pin, 6);
    if (!NUS_STUDENT.test(e)) return fail("Use your NUS student email, e.g. e0123456@u.nus.edu.");
    if (name.length < 2) return fail("Enter your full name.");
    if (!MATRIC.test(matric)) return fail("Matriculation number should look like A0123456X.");
    if (!PIN_RE.test(pin)) return fail("Choose a PIN of 4 to 6 digits.");
    const clash = await env.DB.prepare("SELECT email, matric FROM students WHERE email = ? OR matric = ?").bind(e, matric).all();
    for (const c of clash.results) {
      if (c.email === e) return fail("This email is already registered. Sign in instead.", 409);
      if (c.matric === matric) return fail("This matriculation number is already registered with another email. Ask the lab technician if that's a mistake.", 409);
    }
    const salt = randomHex(16);
    let st;
    try {
      st = await env.DB.prepare("INSERT INTO students (email, matric, name, pin_hash, pin_salt) VALUES (?,?,?,?,?) RETURNING *")
        .bind(e, matric, name, await pbkdf2(pin, salt), salt).first();
    } catch (err) {
      if (/UNIQUE/i.test(String(err))) return fail("That email or matriculation number is already registered.", 409);
      throw err;
    }
    return json({ ok: true, token: await newStudentSession(env, st.id), student: publicStudent(st, false) }, 201);
  }

  if (p === "/api/students/login" && m === "POST") {
    const b = await body(req);
    const e = email(b.email), pin = str(b.pin, 6);
    const L = limits(env);
    const st = await env.DB.prepare("SELECT * FROM students WHERE email = ?").bind(e).first();
    if (!st || !st.pin_hash) return fail("Wrong email or PIN.", 401);
    if (st.locked_until > Date.now()) {
      const mins = Math.ceil((st.locked_until - Date.now()) / 60000);
      return fail(`Too many wrong PINs. Try again in ${mins} min, or ask the technician to reset your sign-in.`, 429);
    }
    if (!PIN_RE.test(pin) || (await pbkdf2(pin, st.pin_salt)) !== st.pin_hash) {
      const fails = st.pin_fails + 1;
      const lock = fails >= L.pinTries ? Date.now() + L.lockMinutes * 60000 : 0;
      await env.DB.prepare("UPDATE students SET pin_fails = ?, locked_until = ? WHERE id = ?").bind(lock ? 0 : fails, lock, st.id).run();
      return fail(lock ? `Too many wrong PINs. Locked for ${L.lockMinutes} minutes.` : `Wrong PIN. ${L.pinTries - fails} ${L.pinTries - fails === 1 ? "try" : "tries"} left.`, 401);
    }
    await env.DB.prepare("UPDATE students SET pin_fails = 0, locked_until = 0 WHERE id = ?").bind(st.id).run();
    return json({ ok: true, token: await newStudentSession(env, st.id), student: publicStudent(st, await countPasskeys(env, st.id)) });
  }

  // After a technician resets a student's sign-in, the student enters the code the technician gave them plus a new PIN.
  if (p === "/api/students/setup" && m === "POST") {
    const b = await body(req);
    const e = email(b.email), code = str(b.code, 10).replace(/\D/g, ""), pin = str(b.pin, 6);
    if (!PIN_RE.test(pin)) return fail("Choose a PIN of 4 to 6 digits.");
    const st = await env.DB.prepare("SELECT * FROM students WHERE email = ?").bind(e).first();
    if (!st || !st.setup_hash || st.setup_expires < Date.now()) return fail("No valid reset code. Ask the technician for a new one.");
    if (st.locked_until > Date.now()) return fail("Too many wrong tries. Ask the technician for a new code.", 429);
    if ((await sha256(st.email + ":" + code)) !== st.setup_hash) {
      const fails = st.pin_fails + 1;
      await env.DB.prepare("UPDATE students SET pin_fails = ?, setup_hash = CASE WHEN ? >= 5 THEN NULL ELSE setup_hash END WHERE id = ?").bind(fails, fails, st.id).run();
      return fail(fails >= 5 ? "Too many wrong tries. Ask the technician for a new code." : "Wrong code.", 401);
    }
    const salt = randomHex(16);
    await env.DB.prepare("UPDATE students SET pin_hash=?, pin_salt=?, pin_fails=0, locked_until=0, setup_hash=NULL, setup_expires=0 WHERE id=?")
      .bind(await pbkdf2(pin, salt), salt, st.id).run();
    return json({ ok: true, token: await newStudentSession(env, st.id), student: publicStudent(st, false) });
  }

  if (p === "/api/students/logout" && m === "POST") {
    const tok = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
    if (tok) await env.DB.prepare("DELETE FROM student_sessions WHERE token_hash = ?").bind(await sha256(tok)).run();
    return json({ ok: true });
  }

  // ===== passkeys (Face ID / fingerprint / screen lock) =====
  const rpID = url.hostname, origin = url.origin;

  if (p === "/api/passkeys/register/options" && m === "POST") {
    const st = await studentAuth(req, env);
    if (!st) return notSignedIn();
    const existing = (await env.DB.prepare("SELECT id, transports FROM passkeys WHERE student_id = ?").bind(st.id).all()).results;
    const options = await generateRegistrationOptions({
      rpName: env.LAB_NAME || "Lab Equipment Loan",
      rpID,
      userName: st.email,
      userDisplayName: st.name,
      userID: new TextEncoder().encode("student-" + st.id),
      attestationType: "none",
      excludeCredentials: existing.map((c) => ({ id: c.id, transports: JSON.parse(c.transports) })),
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
    });
    const id = randomHex(16);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM webauthn_challenges WHERE expires_at < ?").bind(Date.now()),
      env.DB.prepare("INSERT INTO webauthn_challenges (id, challenge, student_id, purpose, expires_at) VALUES (?,?,?,?,?)").bind(id, options.challenge, st.id, "register", Date.now() + 5 * 60000),
    ]);
    return json({ challengeId: id, options });
  }
  if (p === "/api/passkeys/register/verify" && m === "POST") {
    const st = await studentAuth(req, env);
    if (!st) return notSignedIn();
    const b = await body(req);
    const ch = await env.DB.prepare("SELECT * FROM webauthn_challenges WHERE id = ? AND student_id = ? AND purpose = 'register'").bind(str(b.challengeId, 64), st.id).first();
    if (!ch || ch.expires_at < Date.now()) return fail("That took too long. Try again.");
    await env.DB.prepare("DELETE FROM webauthn_challenges WHERE id = ?").bind(ch.id).run();
    let v;
    try {
      v = await verifyRegistrationResponse({ response: b.response, expectedChallenge: ch.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true });
    } catch (err) {
      return fail("Couldn't set up Face ID / fingerprint: " + err.message);
    }
    if (!v.verified) return fail("Couldn't set up Face ID / fingerprint.");
    const c = v.registrationInfo.credential;
    await env.DB.prepare("INSERT OR REPLACE INTO passkeys (id, student_id, public_key, counter, transports) VALUES (?,?,?,?,?)")
      .bind(c.id, st.id, b64url(c.publicKey), c.counter || 0, JSON.stringify(c.transports || [])).run();
    return json({ ok: true });
  }
  if (p === "/api/passkeys/login/options" && m === "POST") {
    const e = email((await body(req)).email);
    const st = await env.DB.prepare("SELECT id FROM students WHERE email = ?").bind(e).first();
    const creds = st ? (await env.DB.prepare("SELECT id, transports FROM passkeys WHERE student_id = ?").bind(st.id).all()).results : [];
    if (!creds.length) return fail("No Face ID / fingerprint set up for this account. Use your PIN.", 404);
    const options = await generateAuthenticationOptions({
      rpID,
      allowCredentials: creds.map((c) => ({ id: c.id, transports: JSON.parse(c.transports) })),
      userVerification: "required",
    });
    const id = randomHex(16);
    await env.DB.prepare("INSERT INTO webauthn_challenges (id, challenge, student_id, purpose, expires_at) VALUES (?,?,?,?,?)")
      .bind(id, options.challenge, st.id, "login", Date.now() + 5 * 60000).run();
    return json({ challengeId: id, options });
  }
  if (p === "/api/passkeys/login/verify" && m === "POST") {
    const b = await body(req);
    const ch = await env.DB.prepare("SELECT * FROM webauthn_challenges WHERE id = ? AND purpose = 'login'").bind(str(b.challengeId, 64)).first();
    if (!ch || ch.expires_at < Date.now()) return fail("That took too long. Try again.");
    await env.DB.prepare("DELETE FROM webauthn_challenges WHERE id = ?").bind(ch.id).run();
    const cred = await env.DB.prepare("SELECT * FROM passkeys WHERE id = ? AND student_id = ?").bind(str(b.response?.id, 1024), ch.student_id).first();
    if (!cred) return fail("This Face ID / fingerprint isn't linked to the account. Use your PIN.", 401);
    let v;
    try {
      v = await verifyAuthenticationResponse({
        response: b.response, expectedChallenge: ch.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
        credential: { id: cred.id, publicKey: fromB64url(cred.public_key), counter: cred.counter, transports: JSON.parse(cred.transports) },
      });
    } catch (err) {
      return fail("Sign-in failed: " + err.message, 401);
    }
    if (!v.verified) return fail("Sign-in failed.", 401);
    await env.DB.prepare("UPDATE passkeys SET counter = ? WHERE id = ?").bind(v.authenticationInfo.newCounter, cred.id).run();
    const st = await env.DB.prepare("SELECT * FROM students WHERE id = ?").bind(ch.student_id).first();
    return json({ ok: true, token: await newStudentSession(env, st.id), student: publicStudent(st, true) });
  }

  // ===== everything below needs a signed-in student (except /api/tech/*) =====
  if (p === "/api/students/me" && m === "GET") {
    const st = await studentAuth(req, env);
    if (!st) return notSignedIn();
    return json(publicStudent(st, await countPasskeys(env, st.id)));
  }

  // ----- projects -----
  if (p === "/api/projects" && m === "GET") {
    const st = await studentAuth(req, env);
    if (!st) return notSignedIn();
    const r = await env.DB.prepare("SELECT * FROM projects WHERE student_email = ? AND archived = 0 ORDER BY created_at").bind(st.email).all();
    return json(r.results);
  }
  if (p === "/api/projects" && m === "POST") {
    const st = await studentAuth(req, env);
    if (!st) return notSignedIn();
    const closed = closedResponse(env);
    if (closed) return closed;
    const b = await body(req);
    const title = str(b.title, 80);
    if (!title) return fail("Module / project name is required.");
    const supEmail = email(b.supervisorEmail);
    if (supEmail && !validEmail(supEmail)) return fail("Supervisor email doesn't look right.");
    const n = (await env.DB.prepare("SELECT COUNT(*) n FROM projects WHERE student_email = ? AND archived = 0").bind(st.email).first()).n;
    if (n >= limits(env).projects) return fail(`You can have up to ${limits(env).projects} projects. Archive one first.`, 429);
    const r = await env.DB.prepare(
      "INSERT INTO projects (student_email, title, project_code, supervisor_name, supervisor_email) VALUES (?,?,?,?,?) RETURNING *"
    ).bind(st.email, title, str(b.projectCode, 40), str(b.supervisorName, 80), supEmail).first();
    return json(r, 201);
  }
  if ((match = p.match(/^\/api\/projects\/(\d+)$/)) && m === "PUT") {
    const st = await studentAuth(req, env);
    if (!st) return notSignedIn();
    const closed = closedResponse(env);
    if (closed) return closed;
    const b = await body(req);
    const title = str(b.title, 80);
    if (!title) return fail("Module / project name is required.");
    const supEmail = email(b.supervisorEmail);
    if (supEmail && !validEmail(supEmail)) return fail("Supervisor email doesn't look right.");
    const r = await env.DB.prepare(
      "UPDATE projects SET title=?, project_code=?, supervisor_name=?, supervisor_email=? WHERE id=? AND student_email=? RETURNING *"
    ).bind(title, str(b.projectCode, 40), str(b.supervisorName, 80), supEmail, +match[1], st.email).first();
    return r ? json(r) : fail("Project not found.", 404);
  }
  if ((match = p.match(/^\/api\/projects\/(\d+)\/archive$/)) && m === "POST") {
    const st = await studentAuth(req, env);
    if (!st) return notSignedIn();
    const r = await env.DB.prepare("UPDATE projects SET archived=1 WHERE id=? AND student_email=?").bind(+match[1], st.email).run();
    return r.meta.changes ? json({ ok: true }) : fail("Project not found.", 404);
  }

  // ----- student loans -----
  if (p === "/api/loans" && m === "GET") {
    const st = await studentAuth(req, env);
    if (!st) return notSignedIn();
    return json(await loadLoans(env, "student_email = ?", [st.email]));
  }
  if (p === "/api/loans" && m === "POST") {
    const st = await studentAuth(req, env);
    if (!st) return notSignedIn();
    const closed = closedResponse(env);
    if (closed) return closed;
    const L = limits(env);
    const b = await body(req);
    const proj = await env.DB.prepare("SELECT * FROM projects WHERE id=? AND student_email=? AND archived=0").bind(+b.projectId, st.email).first();
    if (!proj) return fail("Choose a project first. Add one under My projects.");
    if (!isDate(b.expectedReturnDate) || b.expectedReturnDate < sgToday()) return fail("Choose a return date that isn't in the past.");
    const items = (Array.isArray(b.items) ? b.items : [])
      .map((i) => ({ name: str(i.name, 120), qty: Math.max(1, Math.min(99, parseInt(i.qty, 10) || 1)) }))
      .filter((i) => i.name);
    if (!items.length) return fail("Add at least one item.");
    if (items.length > L.itemsPerLoan) return fail(`Up to ${L.itemsPerLoan} items per loan.`);

    const pending = (await env.DB.prepare(
      "SELECT COUNT(DISTINCT l.id) n FROM loans l JOIN items i ON i.loan_id = l.id WHERE l.student_email = ? AND i.status = 'Pending'"
    ).bind(st.email).first()).n;
    if (pending >= L.pendingLoans) return fail(`You already have ${pending} loan${pending > 1 ? "s" : ""} waiting for the technician. Collect or cancel ${pending > 1 ? "them" : "it"} first.`, 429);
    const today = (await env.DB.prepare("SELECT COUNT(*) n FROM loans WHERE student_email = ? AND created_at >= ?").bind(st.email, sgDayStartUtcIso()).first()).n;
    if (today >= L.loansPerDay) return fail(`Limit of ${L.loansPerDay} loans per day reached. Try again tomorrow.`, 429);

    const id = newLoanId();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO loans (id, student_name, student_email, student_matric, module_code, project_code, supervisor_name, supervisor_email, expected_return_date) VALUES (?,?,?,?,?,?,?,?,?)"
      ).bind(id, st.name, st.email, st.matric, proj.title, proj.project_code, proj.supervisor_name, proj.supervisor_email, b.expectedReturnDate),
      ...items.map((i) => env.DB.prepare("INSERT INTO items (loan_id, name, qty) VALUES (?,?,?)").bind(id, i.name, i.qty)),
    ]);
    return json({ ok: true, loanId: id }, 201);
  }
  if ((match = p.match(/^\/api\/loans\/([\w-]+)\/cancel$/)) && m === "POST") {
    const st = await studentAuth(req, env);
    if (!st) return notSignedIn();
    const r = await env.DB.prepare(
      "UPDATE items SET status='Rejected', issued_by='Cancelled by student', issued_at=? WHERE loan_id=? AND status='Pending' AND loan_id IN (SELECT id FROM loans WHERE student_email=?)"
    ).bind(now(), match[1], st.email).run();
    return r.meta.changes ? json({ ok: true }) : fail("Only loans still waiting for the technician can be cancelled.");
  }
  if ((match = p.match(/^\/api\/loans\/([\w-]+)\/request$/)) && m === "POST") {
    const st = await studentAuth(req, env);
    if (!st) return notSignedIn();
    const closed = closedResponse(env);
    if (closed) return closed;
    const b = await body(req);
    const type = b.type === "Return" ? "Return" : b.type === "Edit" ? "Edit" : null;
    if (!type) return fail("Unknown request type.");
    const [loan] = await loadLoans(env, "id = ? AND student_email = ?", [match[1], st.email]);
    if (!loan) return fail("Loan not found.", 404);
    if (!loan.items.some((i) => i.status === "Issued")) return fail("Only loans that have been issued can be changed.");
    if (loan.request_status === "Open") return fail("There's already an open request on this loan.");
    const L = limits(env);
    const reqToday = (await env.DB.prepare("SELECT COUNT(*) n FROM loans WHERE student_email = ? AND requested_at >= ?").bind(st.email, sgDayStartUtcIso()).first()).n;
    if (reqToday >= L.requestsPerDay) return fail(`Limit of ${L.requestsPerDay} requests per day reached. Try again tomorrow.`, 429);
    let newDate = null;
    if (type === "Edit") {
      if (b.newReturnDate) {
        if (!isDate(b.newReturnDate) || b.newReturnDate < sgToday()) return fail("Choose a new return date that isn't in the past.");
        newDate = b.newReturnDate;
      }
      if (!newDate && !str(b.note)) return fail("Give a new return date or say what you'd like changed.");
    }
    await env.DB.prepare(
      "UPDATE loans SET request_type=?, request_status='Open', request_note=?, requested_return_date=?, requested_at=?, request_handled_by=NULL WHERE id=?"
    ).bind(type, str(b.note, 500), newDate, now(), loan.id).run();
    return json({ ok: true });
  }
  if ((match = p.match(/^\/api\/loans\/([\w-]+)\/request\/cancel$/)) && m === "POST") {
    const st = await studentAuth(req, env);
    if (!st) return notSignedIn();
    const r = await env.DB.prepare(
      "UPDATE loans SET request_status=NULL, request_type=NULL, request_note=NULL, requested_return_date=NULL WHERE id=? AND student_email=? AND request_status='Open'"
    ).bind(match[1], st.email).run();
    return r.meta.changes ? json({ ok: true }) : fail("No open request to cancel.");
  }

  // ===== technician sign-in =====
  if (p === "/api/tech/login/start" && m === "POST") {
    const e = email((await body(req)).email);
    const name = technicians(env)[e];
    if (!name) return fail("That email isn't on the technician list.", 403);
    const prev = await env.DB.prepare("SELECT sent_at FROM tech_codes WHERE email = ?").bind(e).first();
    if (prev && Date.now() - prev.sent_at < RESEND_GAP) return fail("A code was just sent. Wait a minute before asking for another.", 429);
    const code = sixDigits();
    const t = Date.now();
    await env.DB.prepare(
      "INSERT INTO tech_codes (email, code_hash, expires_at, attempts, sent_at) VALUES (?,?,?,0,?) ON CONFLICT(email) DO UPDATE SET code_hash=excluded.code_hash, expires_at=excluded.expires_at, attempts=0, sent_at=excluded.sent_at"
    ).bind(e, await sha256(e + ":" + code), t + CODE_TTL, t).run();
    return json({ ok: true, ...(await sendCode(env, e, name, code)) });
  }
  if (p === "/api/tech/login/verify" && m === "POST") {
    const b = await body(req);
    const e = email(b.email);
    const code = str(b.code, 10).replace(/\D/g, "");
    const name = technicians(env)[e];
    if (!name) return fail("That email isn't on the technician list.", 403);
    const row = await env.DB.prepare("SELECT * FROM tech_codes WHERE email = ?").bind(e).first();
    if (!row || row.expires_at < Date.now()) return fail("That code has expired. Ask for a new one.");
    if (row.attempts >= MAX_TRIES) return fail("Too many wrong tries. Ask for a new code.", 429);
    if ((await sha256(e + ":" + code)) !== row.code_hash) {
      await env.DB.prepare("UPDATE tech_codes SET attempts = attempts + 1 WHERE email = ?").bind(e).run();
      return fail(`Wrong code. ${MAX_TRIES - row.attempts - 1} tries left.`);
    }
    const token = randomHex(32);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM tech_codes WHERE email = ?").bind(e),
      env.DB.prepare("DELETE FROM tech_sessions WHERE expires_at < ?").bind(Date.now()),
      env.DB.prepare("INSERT INTO tech_sessions (token_hash, email, name, expires_at) VALUES (?,?,?,?)").bind(await sha256(token), e, name, Date.now() + TECH_SESSION_TTL),
    ]);
    return json({ ok: true, token, name, email: e });
  }
  if (p === "/api/tech/logout" && m === "POST") {
    const tok = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
    if (tok) await env.DB.prepare("DELETE FROM tech_sessions WHERE token_hash = ?").bind(await sha256(tok)).run();
    return json({ ok: true });
  }

  // ===== technician counter =====
  if (p.startsWith("/api/tech/")) {
    const t = await techCheck(req, env);
    if (t.error) return fail(t.error, 401);
    const DB = env.DB;

    if (p === "/api/tech/overview" && m === "GET") {
      const pending = await loadLoans(env, "id IN (SELECT loan_id FROM items WHERE status='Pending')", []);
      pending.sort((a, b) => a.created_at.localeCompare(b.created_at));
      const requests = await loadLoans(env, "request_status = 'Open'", []);
      requests.sort((a, b) => (a.requested_at || "").localeCompare(b.requested_at || ""));
      const outstanding = (
        await DB.prepare(
          `SELECT i.*, l.student_name, l.student_email, l.student_matric, l.module_code, l.expected_return_date
           FROM items i JOIN loans l ON l.id = i.loan_id
           WHERE i.status = 'Issued' ORDER BY l.expected_return_date, l.id, i.id`
        ).all()
      ).results;
      return json({ pending, requests, outstanding, today: sgToday() });
    }

    if (p === "/api/tech/students" && m === "GET") {
      const q = str(url.searchParams.get("q"), 80);
      if (q.length < 3) return json([]);
      const like = `%${q}%`;
      const rows = (await DB.prepare(
        `SELECT s.id, s.email, s.matric, s.name, s.verified_at, s.verified_by, s.locked_until,
                (SELECT COUNT(*) FROM passkeys k WHERE k.student_id = s.id) AS passkeys
         FROM students s WHERE s.matric LIKE ? OR s.email LIKE ? OR s.name LIKE ? ORDER BY s.name LIMIT 20`
      ).bind(like.toUpperCase(), like.toLowerCase(), like).all()).results;
      return json(rows);
    }
    if ((match = p.match(/^\/api\/tech\/students\/(\d+)\/verify$/)) && m === "POST") {
      await DB.prepare("UPDATE students SET verified_at = COALESCE(verified_at, ?), verified_by = COALESCE(verified_by, ?) WHERE id = ?").bind(now(), t.name, +match[1]).run();
      return json({ ok: true });
    }
    if ((match = p.match(/^\/api\/tech\/students\/(\d+)\/reset$/)) && m === "POST") {
      const st = await DB.prepare("SELECT * FROM students WHERE id = ?").bind(+match[1]).first();
      if (!st) return fail("Student not found.", 404);
      const code = sixDigits();
      await DB.batch([
        DB.prepare("UPDATE students SET pin_hash=NULL, pin_salt=NULL, pin_fails=0, locked_until=0, setup_hash=?, setup_expires=? WHERE id=?")
          .bind(await sha256(st.email + ":" + code), Date.now() + 15 * 60000, st.id),
        DB.prepare("DELETE FROM passkeys WHERE student_id = ?").bind(st.id),
        DB.prepare("DELETE FROM student_sessions WHERE student_id = ?").bind(st.id),
      ]);
      return json({ ok: true, setupCode: code, validMinutes: 15 });
    }

    if (p === "/api/tech/action" && m === "POST") {
      const b = await body(req);
      const ts = now();
      switch (b.action) {
        case "Confirm":
        case "Reject": {
          const loanId = str(b.loanId, 40);
          const st = b.action === "Confirm" ? "Issued" : "Rejected";
          const stmts = [DB.prepare(`UPDATE items SET status=?, issued_by=?, issued_at=? WHERE loan_id=? AND status='Pending'`).bind(st, t.name, ts, loanId)];
          // Confirming in person = the technician has checked the student card.
          if (b.action === "Confirm" && b.idChecked)
            stmts.push(DB.prepare("UPDATE students SET verified_at = COALESCE(verified_at, ?), verified_by = COALESCE(verified_by, ?) WHERE email = (SELECT student_email FROM loans WHERE id = ?)").bind(ts, t.name, loanId));
          const [r] = await DB.batch(stmts);
          return r.meta.changes ? json({ ok: true }) : fail("Nothing pending on that loan any more.");
        }
        case "Close": {
          const outcome = ["Returned", "Lost", "Damaged"].includes(b.outcome) ? b.outcome : null;
          if (!outcome) return fail("Pick Returned, Lost or Damaged.");
          const ids = (Array.isArray(b.itemIds) ? b.itemIds : []).map((x) => parseInt(x, 10)).filter(Boolean);
          if (!ids.length) return fail("No items given.");
          const ph = ids.map(() => "?").join(",");
          const r = await DB.prepare(`UPDATE items SET status=?, received_by=?, closed_at=? WHERE id IN (${ph}) AND status='Issued'`).bind(outcome, t.name, ts, ...ids).run();
          return r.meta.changes ? json({ ok: true, closed: r.meta.changes }) : fail("Those items aren't out on loan.");
        }
        case "AcceptRequest": {
          const loan = await DB.prepare("SELECT * FROM loans WHERE id=? AND request_status='Open'").bind(str(b.loanId, 40)).first();
          if (!loan) return fail("That request isn't open any more.");
          const stmts = [];
          if (loan.request_type === "Return") {
            stmts.push(DB.prepare(`UPDATE items SET status='Returned', received_by=?, closed_at=? WHERE loan_id=? AND status='Issued'`).bind(t.name, ts, loan.id));
          } else if (loan.requested_return_date) {
            stmts.push(DB.prepare("UPDATE loans SET expected_return_date=? WHERE id=?").bind(loan.requested_return_date, loan.id));
          }
          stmts.push(DB.prepare("UPDATE loans SET request_status='Accepted', request_handled_by=? WHERE id=?").bind(t.name, loan.id));
          await DB.batch(stmts);
          return json({ ok: true });
        }
        case "DeclineRequest": {
          const r = await DB.prepare("UPDATE loans SET request_status='Declined', request_handled_by=? WHERE id=? AND request_status='Open'").bind(t.name, str(b.loanId, 40)).run();
          return r.meta.changes ? json({ ok: true }) : fail("That request isn't open any more.");
        }
        default:
          return fail("Unknown action.");
      }
    }
  }

  return fail("Not found.", 404);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) {
      try {
        return await route(req, env, url);
      } catch (err) {
        console.error(err);
        return fail("Server error: " + (err && err.message ? err.message : "unknown"), 500);
      }
    }
    return env.ASSETS.fetch(req);
  },
};
