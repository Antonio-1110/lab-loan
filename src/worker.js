// Lab Equipment Loan — Cloudflare Worker API.
// Static front end is served from ./public by the ASSETS binding; only /api/* reaches this code.

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
const fail = (msg, status = 400) => json({ error: msg }, status);

const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const isDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s));
const today = () => new Date().toISOString().slice(0, 10);
const str = (v, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const email = (v) => str(v, 254).toLowerCase();
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

function newLoanId() {
  const d = new Date(Date.now() + 8 * 3600e3); // Singapore date in the ID
  const ymd = d.toISOString().slice(2, 10).replace(/-/g, "");
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const rnd = crypto.getRandomValues(new Uint8Array(4));
  return `L-${ymd}-${[...rnd].map((b) => alphabet[b % alphabet.length]).join("")}`;
}

async function body(req) {
  try {
    return await req.json();
  } catch {
    return {};
  }
}

// ---------- students (format check only: no email proof, by design) ----------
const NUS_STUDENT = /^[a-z0-9._%+-]+@u\.nus\.edu$/;
const MATRIC = /^A\d{7}[A-Z]$/;

async function getStudent(env, e) {
  if (!NUS_STUDENT.test(e)) return null;
  return env.DB.prepare("SELECT * FROM students WHERE email = ?").bind(e).first();
}
const notRegistered = () => fail("Sign in with your @u.nus.edu email first.", 401);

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
async function sha256(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const randomHex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");
const CODE_TTL = 10 * 60 * 1000, RESEND_GAP = 60 * 1000, SESSION_TTL = 12 * 3600 * 1000, MAX_TRIES = 5;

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
  return loans.map((l) => {
    const its = byLoan[l.id] || [];
    return { ...l, items: its, status: loanStatus(its) };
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
async function route(req, env, url) {
  const p = url.pathname.replace(/\/+$/, "");
  const m = req.method;
  let match;

  if (p === "/api/config" && m === "GET") {
    return json({ semesterEnd: env.SEMESTER_END || "", labName: env.LAB_NAME || "Lab Equipment Loan" });
  }

  // ----- students -----
  if (p === "/api/students/lookup" && m === "POST") {
    const b = await body(req);
    const e = email(b.email);
    if (!NUS_STUDENT.test(e)) return fail("Use your NUS student email, e.g. e0123456@u.nus.edu.");
    const st = await getStudent(env, e);
    return json(st ? { registered: true, student: { email: st.email, name: st.name, matric: st.matric } } : { registered: false });
  }
  if (p === "/api/students/register" && m === "POST") {
    const b = await body(req);
    const e = email(b.email);
    const name = str(b.name, 80).replace(/\s+/g, " ");
    const matric = str(b.matric, 12).toUpperCase().replace(/\s/g, "");
    if (!NUS_STUDENT.test(e)) return fail("Use your NUS student email, e.g. e0123456@u.nus.edu.");
    if (name.length < 2) return fail("Enter your full name.");
    if (!MATRIC.test(matric)) return fail("Matriculation number should look like A0123456X.");
    const clash = await env.DB.prepare("SELECT email, matric FROM students WHERE email = ? OR matric = ?").bind(e, matric).all();
    for (const c of clash.results) {
      if (c.email === e) return fail("This email is already registered. Sign in instead.", 409);
      if (c.matric === matric) return fail("This matriculation number is already registered with another email. Ask the lab technician if that's a mistake.", 409);
    }
    try {
      await env.DB.prepare("INSERT INTO students (email, matric, name) VALUES (?,?,?)").bind(e, matric, name).run();
    } catch (err) {
      if (/UNIQUE/i.test(String(err))) return fail("That email or matriculation number is already registered.", 409);
      throw err;
    }
    return json({ ok: true, student: { email: e, name, matric } }, 201);
  }

  // ----- projects -----
  if (p === "/api/projects" && m === "GET") {
    const e = email(url.searchParams.get("email"));
    if (!(await getStudent(env, e))) return notRegistered();
    const r = await env.DB.prepare("SELECT * FROM projects WHERE student_email = ? AND archived = 0 ORDER BY created_at").bind(e).all();
    return json(r.results);
  }
  if (p === "/api/projects" && m === "POST") {
    const b = await body(req);
    const e = email(b.email);
    const title = str(b.title, 80);
    if (!(await getStudent(env, e))) return notRegistered();
    if (!title) return fail("Module / project name is required.");
    const supEmail = email(b.supervisorEmail);
    if (supEmail && !validEmail(supEmail)) return fail("Supervisor email doesn't look right.");
    const r = await env.DB.prepare(
      "INSERT INTO projects (student_email, title, project_code, supervisor_name, supervisor_email) VALUES (?,?,?,?,?) RETURNING *"
    ).bind(e, title, str(b.projectCode, 40), str(b.supervisorName, 80), supEmail).first();
    return json(r, 201);
  }
  if ((match = p.match(/^\/api\/projects\/(\d+)$/)) && m === "PUT") {
    const b = await body(req);
    const e = email(b.email);
    const title = str(b.title, 80);
    if (!title) return fail("Module / project name is required.");
    const supEmail = email(b.supervisorEmail);
    if (supEmail && !validEmail(supEmail)) return fail("Supervisor email doesn't look right.");
    const r = await env.DB.prepare(
      "UPDATE projects SET title=?, project_code=?, supervisor_name=?, supervisor_email=? WHERE id=? AND student_email=? RETURNING *"
    ).bind(title, str(b.projectCode, 40), str(b.supervisorName, 80), supEmail, +match[1], e).first();
    return r ? json(r) : fail("Project not found.", 404);
  }
  if ((match = p.match(/^\/api\/projects\/(\d+)\/archive$/)) && m === "POST") {
    const b = await body(req);
    const r = await env.DB.prepare("UPDATE projects SET archived=1 WHERE id=? AND student_email=?").bind(+match[1], email(b.email)).run();
    return r.meta.changes ? json({ ok: true }) : fail("Project not found.", 404);
  }

  // ----- student loans -----
  if (p === "/api/loans" && m === "GET") {
    const e = email(url.searchParams.get("email"));
    if (!(await getStudent(env, e))) return notRegistered();
    return json(await loadLoans(env, "student_email = ?", [e]));
  }
  if (p === "/api/loans" && m === "POST") {
    const b = await body(req);
    const e = email(b.email);
    const st = await getStudent(env, e);
    if (!st) return notRegistered();
    const proj = await env.DB.prepare("SELECT * FROM projects WHERE id=? AND student_email=? AND archived=0").bind(+b.projectId, e).first();
    if (!proj) return fail("Choose a project first. Add one under My projects.");
    if (!isDate(b.expectedReturnDate) || b.expectedReturnDate < today()) return fail("Choose a return date that isn't in the past.");
    const items = (Array.isArray(b.items) ? b.items : [])
      .map((i) => ({ name: str(i.name, 120), qty: Math.max(1, Math.min(999, parseInt(i.qty, 10) || 1)) }))
      .filter((i) => i.name);
    if (!items.length) return fail("Add at least one item.");
    if (items.length > 50) return fail("Too many items in one loan (max 50).");

    const id = newLoanId();
    const stmts = [
      env.DB.prepare(
        "INSERT INTO loans (id, student_name, student_email, student_matric, module_code, project_code, supervisor_name, supervisor_email, expected_return_date) VALUES (?,?,?,?,?,?,?,?,?)"
      ).bind(id, st.name, e, st.matric, proj.title, proj.project_code, proj.supervisor_name, proj.supervisor_email, b.expectedReturnDate),
      ...items.map((i) => env.DB.prepare("INSERT INTO items (loan_id, name, qty) VALUES (?,?,?)").bind(id, i.name, i.qty)),
    ];
    await env.DB.batch(stmts);
    return json({ ok: true, loanId: id }, 201);
  }
  if ((match = p.match(/^\/api\/loans\/([\w-]+)\/request$/)) && m === "POST") {
    const b = await body(req);
    const e = email(b.email);
    const type = b.type === "Return" ? "Return" : b.type === "Edit" ? "Edit" : null;
    if (!type) return fail("Unknown request type.");
    const [loan] = await loadLoans(env, "id = ? AND student_email = ?", [match[1], e]);
    if (!loan) return fail("Loan not found.", 404);
    if (!loan.items.some((i) => i.status === "Issued")) return fail("Only loans that have been issued can be changed.");
    if (loan.request_status === "Open") return fail("There's already an open request on this loan.");
    let newDate = null;
    if (type === "Edit") {
      if (b.newReturnDate) {
        if (!isDate(b.newReturnDate) || b.newReturnDate < today()) return fail("Choose a new return date that isn't in the past.");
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
    const b = await body(req);
    const r = await env.DB.prepare(
      "UPDATE loans SET request_status=NULL, request_type=NULL, request_note=NULL, requested_return_date=NULL, requested_at=NULL WHERE id=? AND student_email=? AND request_status='Open'"
    ).bind(match[1], email(b.email)).run();
    return r.meta.changes ? json({ ok: true }) : fail("No open request to cancel.");
  }

  // ----- technician sign-in -----
  if (p === "/api/tech/login/start" && m === "POST") {
    const b = await body(req);
    const e = email(b.email);
    const name = technicians(env)[e];
    if (!name) return fail("That email isn't on the technician list.", 403);
    const prev = await env.DB.prepare("SELECT sent_at FROM tech_codes WHERE email = ?").bind(e).first();
    if (prev && Date.now() - prev.sent_at < RESEND_GAP) return fail("A code was just sent. Wait a minute before asking for another.", 429);
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
    const t = Date.now();
    await env.DB.prepare(
      "INSERT INTO tech_codes (email, code_hash, expires_at, attempts, sent_at) VALUES (?,?,?,0,?) ON CONFLICT(email) DO UPDATE SET code_hash=excluded.code_hash, expires_at=excluded.expires_at, attempts=0, sent_at=excluded.sent_at"
    ).bind(e, await sha256(e + ":" + code), t + CODE_TTL, t).run();
    const r = await sendCode(env, e, name, code);
    return json({ ok: true, ...r });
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
      env.DB.prepare("INSERT INTO tech_sessions (token_hash, email, name, expires_at) VALUES (?,?,?,?)").bind(await sha256(token), e, name, Date.now() + SESSION_TTL),
    ]);
    return json({ ok: true, token, name, email: e });
  }
  if (p === "/api/tech/logout" && m === "POST") {
    const tok = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
    if (tok) await env.DB.prepare("DELETE FROM tech_sessions WHERE token_hash = ?").bind(await sha256(tok)).run();
    return json({ ok: true });
  }

  // ----- technician counter -----
  if (p === "/api/tech/overview" && m === "GET") {
    const t = await techCheck(req, env);
    if (t.error) return fail(t.error, 401);
    const pending = await loadLoans(env, "id IN (SELECT loan_id FROM items WHERE status='Pending')", []);
    pending.sort((a, b) => a.created_at.localeCompare(b.created_at));
    const requests = await loadLoans(env, "request_status = 'Open'", []);
    requests.sort((a, b) => (a.requested_at || "").localeCompare(b.requested_at || ""));
    const outstanding = (
      await env.DB.prepare(
        `SELECT i.*, l.student_name, l.student_email, l.student_matric, l.module_code, l.expected_return_date
         FROM items i JOIN loans l ON l.id = i.loan_id
         WHERE i.status = 'Issued' ORDER BY l.expected_return_date, l.id, i.id`
      ).all()
    ).results;
    return json({ pending, requests, outstanding, today: today() });
  }
  if (p === "/api/tech/action" && m === "POST") {
    const t = await techCheck(req, env);
    if (t.error) return fail(t.error, 401);
    const b = await body(req);
    const ts = now();
    const DB = env.DB;
    switch (b.action) {
      case "Confirm":
      case "Reject": {
        const st = b.action === "Confirm" ? "Issued" : "Rejected";
        const r = await DB.prepare(
          `UPDATE items SET status=?, issued_by=?, issued_at=? WHERE loan_id=? AND status='Pending'`
        ).bind(st, t.name, ts, str(b.loanId, 40)).run();
        return r.meta.changes ? json({ ok: true }) : fail("Nothing pending on that loan any more.");
      }
      case "Close": {
        const outcome = ["Returned", "Lost", "Damaged"].includes(b.outcome) ? b.outcome : null;
        if (!outcome) return fail("Pick Returned, Lost or Damaged.");
        const ids = (Array.isArray(b.itemIds) ? b.itemIds : []).map((x) => parseInt(x, 10)).filter(Boolean);
        if (!ids.length) return fail("No items given.");
        const ph = ids.map(() => "?").join(",");
        const r = await DB.prepare(
          `UPDATE items SET status=?, received_by=?, closed_at=? WHERE id IN (${ph}) AND status='Issued'`
        ).bind(outcome, t.name, ts, ...ids).run();
        return r.meta.changes ? json({ ok: true, closed: r.meta.changes }) : fail("Those items aren't out on loan.");
      }
      case "AcceptRequest": {
        const loan = await DB.prepare("SELECT * FROM loans WHERE id=? AND request_status='Open'").bind(str(b.loanId, 40)).first();
        if (!loan) return fail("That request isn't open any more.");
        const stmts = [];
        if (loan.request_type === "Return") {
          stmts.push(
            DB.prepare(`UPDATE items SET status='Returned', received_by=?, closed_at=? WHERE loan_id=? AND status='Issued'`).bind(t.name, ts, loan.id)
          );
        } else if (loan.requested_return_date) {
          stmts.push(DB.prepare("UPDATE loans SET expected_return_date=? WHERE id=?").bind(loan.requested_return_date, loan.id));
        }
        stmts.push(DB.prepare("UPDATE loans SET request_status='Accepted', request_handled_by=? WHERE id=?").bind(t.name, loan.id));
        await DB.batch(stmts);
        return json({ ok: true });
      }
      case "DeclineRequest": {
        const r = await DB.prepare("UPDATE loans SET request_status='Declined', request_handled_by=? WHERE id=? AND request_status='Open'")
          .bind(t.name, str(b.loanId, 40)).run();
        return r.meta.changes ? json({ ok: true }) : fail("That request isn't open any more.");
      }
      default:
        return fail("Unknown action.");
    }
  }
  if (p === "/api/tech/history" && m === "GET") {
    const t = await techCheck(req, env);
    if (t.error) return fail(t.error, 401);
    const q = str(url.searchParams.get("q"), 80);
    const like = `%${q}%`;
    const loans = await loadLoans(
      env,
      q ? "(id LIKE ? OR student_email LIKE ? OR student_name LIKE ? OR student_matric LIKE ? OR module_code LIKE ?) AND created_at >= date('now','-365 day')" : "created_at >= date('now','-60 day')",
      q ? [like, like, like, like, like] : []
    );
    return json(loans.slice(0, 200));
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
