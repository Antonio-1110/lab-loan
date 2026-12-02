import { startRegistration, startAuthentication, browserSupportsWebAuthn, platformAuthenticatorIsAvailable } from "/vendor/webauthn.js";
// Lab Equipment Loan — front end (no framework, no build step).

const $ = (s, el = document) => el.querySelector(s);
const view = $("#view");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmtDate = (d) => (d ? new Date(d + (d.length === 10 ? "T00:00:00" : "")).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "");
const todayStr = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };

// ---------- local "identity" (no sign-in: the student types it once) ----------
const store = {
  get me() { try { return JSON.parse(localStorage.getItem("me")) || null; } catch { return null; } },
  set me(v) { try { localStorage.setItem("me", JSON.stringify(v)); } catch {} },
  get tech() { try { return JSON.parse(localStorage.getItem("tech")) || null; } catch { return null; } },
  set tech(v) { try { localStorage.setItem("tech", JSON.stringify(v)); } catch {} },
};
let config = { semesterEnd: "" };
let tab = "new";
let draftItems = [{ name: "", qty: 1 }];

// ---------- helpers ----------
async function api(path, opts = {}) {
  const headers = { "content-type": "application/json" };
  if (path.startsWith("/api/tech")) {
    const t = store.tech || {};
    if (t.token) headers["authorization"] = "Bearer " + t.token;
  } else if (store.me?.token) {
    headers["authorization"] = "Bearer " + store.me.token;
  }
  const res = await fetch(path, { ...opts, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  let data = {};
  try { data = await res.json(); } catch {}
  if (!res.ok) {
    // a student whose record is gone (or never existed) gets sent back to sign-in
    if (res.status === 401 && store.me && !path.startsWith("/api/tech") && !/login|setup|register/.test(path)) { signOutLocal(); }
    throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status });
  }
  return data;
}
let toastTimer;
function toast(msg, err = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "show" + (err ? " err" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = ""), err ? 4500 : 2500);
}
async function busy(btn, fn) {
  if (btn) btn.disabled = true;
  try { return await fn(); } catch (e) { toast(e.message, true); } finally { if (btn) btn.disabled = false; }
}
function dialog(html, onSubmit) {
  const dlg = $("#dlg"), form = $("#dlgForm");
  form.innerHTML = html;
  dlg.showModal();
  form.onsubmit = async (ev) => {
    const submitter = ev.submitter;
    if (submitter && submitter.value === "cancel") return; // closes the dialog
    ev.preventDefault();
    const ok = await busy(submitter, () => onSubmit(new FormData(form), submitter));
    if (ok !== false && ok !== undefined) dlg.close();
  };
}

// ---------- shell ----------
function setTab(t) {
  tab = t;
  document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === t));
  location.hash = t;
  render();
}
$("#tabs").addEventListener("click", (e) => { const b = e.target.closest("button[data-tab]"); if (b) setTab(b.dataset.tab); });
$("#btnWho").addEventListener("click", async () => {
  if (!confirm("Sign out on this device?")) return;
  try { await api("/api/students/logout", { method: "POST" }); } catch {}
  signOutLocal();
  render();
});
function signOutLocal() {
  if (store.me?.email) localStorage.setItem("lastEmail", store.me.email);
  store.me = null;
  updateWho();
}

function updateWho() {
  const me = store.me, b = $("#btnWho");
  b.hidden = !me;
  if (me) b.textContent = me.name.split(" ")[0] + " · sign out";
}

const NUS_EMAIL = /^[a-z0-9._%+-]+@u\.nus\.edu$/i;
const PIN_RE = /^\d{4,6}$/;
const cancelBtn = (label = "Cancel") => `<button class="btn" value="cancel" formnovalidate>${label}</button>`;
const later = (fn) => setTimeout(fn, 0); // open the next dialog after the current one closes

function askWho(required = false) {
  dialog(`
    <h3>Sign in</h3>
    <label>NUS student email</label>
    <input name="email" type="email" required autocomplete="username" placeholder="e0123456@u.nus.edu" value="${esc(localStorage.getItem("lastEmail") || "")}">
    <p class="muted small">Use your school email ending in <b>@u.nus.edu</b>.</p>
    <div class="btns">${required ? "" : cancelBtn()}<button class="btn primary">Continue</button></div>`,
    async (fd) => {
      const email = fd.get("email").trim().toLowerCase();
      if (!NUS_EMAIL.test(email)) { toast("Use your NUS student email, e.g. e0123456@u.nus.edu.", true); return false; }
      localStorage.setItem("lastEmail", email);
      const r = await api("/api/students/lookup", { method: "POST", body: { email } });
      if (!r.registered) later(() => askRegister(email));
      else if (r.needsSetup) later(() => askSetup(email));
      else if (r.hasPasskey && browserSupportsWebAuthn()) later(() => passkeyLogin(email, r.hasPin));
      else later(() => askPin(email, r.hasPasskey));
      return true;
    });
}

function askRegister(email) {
  dialog(`
    <h3>First time here</h3>
    <p class="muted small">Registering <b>${esc(email)}</b>. You only do this once.</p>
    <label>Full name (as in NUS records)</label>
    <input name="name" required autocomplete="name" maxlength="80">
    <label>Matriculation number</label>
    <input name="matric" required placeholder="A0123456X" maxlength="9" autocapitalize="characters" style="text-transform:uppercase">
    <p class="muted small">Starts with A, 7 digits, ends with a letter. It's on your student card.</p>
    <label>Choose a PIN (4–6 digits)</label>
    <input name="pin" type="password" inputmode="numeric" autocomplete="new-password" required maxlength="6">
    <label>Type the PIN again</label>
    <input name="pin2" type="password" inputmode="numeric" autocomplete="new-password" required maxlength="6">
    <p class="muted small">Bring your student card the first time you collect equipment. The technician checks it once.</p>
    <div class="btns">${cancelBtn("Back")}<button class="btn primary">Register</button></div>`,
    async (fd) => {
      const matric = fd.get("matric").trim().toUpperCase().replace(/\s/g, "");
      const pin = fd.get("pin");
      if (!/^A\d{7}[A-Z]$/.test(matric)) { toast("Matriculation number should look like A0123456X.", true); return false; }
      if (!PIN_RE.test(pin)) { toast("The PIN must be 4 to 6 digits.", true); return false; }
      if (pin !== fd.get("pin2")) { toast("The two PINs don't match.", true); return false; }
      const r = await api("/api/students/register", { method: "POST", body: { email, name: fd.get("name").trim(), matric, pin } });
      later(() => signedIn(r, "Registered. Welcome!"));
      return true;
    });
  backTo(() => askWho(true));
}

function askPin(email, hasPasskey) {
  dialog(`
    <h3>Enter your PIN</h3>
    <p class="muted small">${esc(email)}</p>
    <input name="pin" type="password" inputmode="numeric" autocomplete="current-password" required maxlength="6" autofocus>
    <p class="muted small">Forgot it? Ask the technician at the counter to reset your sign-in (bring your student card).</p>
    <div class="btns">${cancelBtn("Back")}${hasPasskey && browserSupportsWebAuthn() ? '<button class="btn" value="passkey" formnovalidate>Use Face ID / fingerprint</button>' : ""}<button class="btn primary">Sign in</button></div>`,
    async (fd, submitter) => {
      if (submitter?.value === "passkey") { later(() => passkeyLogin(email, true)); return true; }
      const r = await api("/api/students/login", { method: "POST", body: { email, pin: fd.get("pin") } });
      later(() => signedIn(r));
      return true;
    });
  backTo(() => askWho(true));
}

function askSetup(email) {
  dialog(`
    <h3>Set up your sign-in again</h3>
    <p class="muted small">Your sign-in for <b>${esc(email)}</b> was reset. Enter the 6-digit code the technician gave you, then choose a new PIN.</p>
    <label>Code from the technician</label>
    <input name="code" inputmode="numeric" autocomplete="one-time-code" required maxlength="6">
    <label>New PIN (4–6 digits)</label>
    <input name="pin" type="password" inputmode="numeric" autocomplete="new-password" required maxlength="6">
    <div class="btns">${cancelBtn("Back")}<button class="btn primary">Save</button></div>`,
    async (fd) => {
      if (!PIN_RE.test(fd.get("pin"))) { toast("The PIN must be 4 to 6 digits.", true); return false; }
      const r = await api("/api/students/setup", { method: "POST", body: { email, code: fd.get("code"), pin: fd.get("pin") } });
      later(() => signedIn(r, "New PIN saved."));
      return true;
    });
  backTo(() => askWho(true));
}

async function passkeyLogin(email, hasPin) {
  try {
    const o = await api("/api/passkeys/login/options", { method: "POST", body: { email } });
    const response = await startAuthentication({ optionsJSON: o.options });
    const r = await api("/api/passkeys/login/verify", { method: "POST", body: { challengeId: o.challengeId, response } });
    signedIn(r);
  } catch (e) {
    if (e.name !== "NotAllowedError") toast(e.message, true); // NotAllowedError = user cancelled
    if (hasPin) askPin(email, true); else askWho(true);
  }
}

// "Back" buttons go to the previous step instead of just closing
function backTo(fn) {
  const b = $("#dlgForm").querySelector('[value="cancel"]');
  if (b) b.onclick = (ev) => { ev.preventDefault(); $("#dlg").close(); fn(); };
}

async function signedIn(r, msg) {
  store.me = { ...r.student, token: r.token };
  updateWho();
  render();
  if (msg) toast(msg);
  if (!r.student.hasPasskey && localStorage.getItem("passkeyDeclined") !== "1" && browserSupportsWebAuthn()) {
    let ok = false;
    try { ok = await platformAuthenticatorIsAvailable(); } catch {}
    if (ok) offerPasskey();
  }
}

function offerPasskey() {
  dialog(`
    <h3>Faster sign-in?</h3>
    <p>Use Face ID, fingerprint or your phone's screen lock next time instead of typing your PIN.</p>
    <div class="btns"><button class="btn" value="no" formnovalidate>Not now</button><button class="btn primary">Set it up</button></div>`,
    async (fd, submitter) => {
      if (submitter?.value === "no") { localStorage.setItem("passkeyDeclined", "1"); return true; }
      const o = await api("/api/passkeys/register/options", { method: "POST" });
      let response;
      try { response = await startRegistration({ optionsJSON: o.options }); }
      catch (e) { if (e.name === "NotAllowedError") return true; throw e; }
      await api("/api/passkeys/register/verify", { method: "POST", body: { challengeId: o.challengeId, response } });
      store.me = { ...store.me, hasPasskey: true };
      toast("Done. Next time just use Face ID / fingerprint.");
      return true;
    });
}

// Opening hours (Singapore time), computed on the device so the banner stays current
function openNow() {
  const h = config.hours;
  if (!h) return true;
  const sg = new Date(Date.now() + 8 * 3600e3);
  const mins = sg.getUTCHours() * 60 + sg.getUTCMinutes();
  const toMin = (s) => +s.slice(0, 2) * 60 + +s.slice(3, 5);
  return mins >= toMin(h.open) && mins < toMin(h.close);
}
const closedBanner = () => openNow() ? "" :
  `<div class="banner">New loans, requests and registrations are accepted from <b>${esc(config.hours.open)} to ${esc(config.hours.close)}</b> (Singapore time). You can still view your loans.</div>`;

function needMe() {
  if (store.me) return true;
  view.innerHTML = `${closedBanner()}<div class="card empty"><p>Sign in with your NUS student email to borrow equipment.</p><button class="btn primary" id="go">Sign in</button></div>`;
  $("#go").onclick = () => askWho(true);
  return false;
}

async function render() {
  view.onclick = null;
  view.innerHTML = `<div class="empty">Loading…</div>`;
  try {
    if (tab === "new") return await renderNew();
    if (tab === "mine") return await renderMine();
    if (tab === "projects") return await renderProjects();
    if (tab === "counter") return await renderCounter();
  } catch (e) {
    view.innerHTML = `<div class="card empty"><p>${esc(e.message)}</p><button class="btn" id="retry">Try again</button></div>`;
    $("#retry").onclick = render;
  }
}

// ---------- New loan ----------
async function renderNew() {
  if (!needMe()) return;
  const me = store.me;
  const projects = await api(`/api/projects`);
  const sem = config.semesterEnd && config.semesterEnd >= todayStr() ? config.semesterEnd : "";
  view.innerHTML = `
    <h2>New loan</h2>
    <p class="muted small">${esc(me.name)} · ${esc(me.matric)} · ${esc(me.email)}</p>
    ${closedBanner()}
    ${me.verified ? "" : `<div class="banner">Bring your <b>student card</b> when you collect. The technician checks it once.</div>`}
    <div class="card">
      <h3>Project</h3>
      ${projects.length
        ? `<select id="proj">${projects.map((p) => `<option value="${p.id}">${esc([p.title, p.project_code, p.supervisor_name].filter(Boolean).join(" · "))}</option>`).join("")}</select>`
        : `<div class="banner">You have no projects yet. Add one first.</div>`}
      <div class="btns"><button class="btn" id="mgr">Manage my projects</button></div>
    </div>
    <div class="card">
      <h3>Items</h3>
      <div id="items"></div>
      <div class="btns"><button class="btn" id="add">+ Add item</button></div>
    </div>
    <div class="card">
      <h3>Return by</h3>
      <div class="seg">
        <label><input type="radio" name="ret" value="sem" ${sem ? "checked" : "disabled"}> End of semester</label>
        <label><input type="radio" name="ret" value="date" ${sem ? "" : "checked"}> Specific date</label>
      </div>
      <p class="muted small" id="semNote">${sem ? "End of semester: " + fmtDate(sem) : "No end-of-semester date set; pick a date."}</p>
      <input type="date" id="retDate" min="${todayStr()}" ${sem ? "hidden" : ""}>
    </div>
    <button class="btn primary block" id="submit" ${openNow() ? "" : "disabled"}>Submit loan</button>
    <p class="muted small" style="text-align:center">A technician confirms your loan at the counter.</p>`;

  const itemsEl = $("#items");
  const drawItems = () => {
    itemsEl.innerHTML = draftItems.map((it, i) => `
      <div class="item-row" data-i="${i}">
        <input placeholder="Item description" value="${esc(it.name)}" data-f="name" maxlength="120">
        <input type="number" min="1" max="999" inputmode="numeric" value="${it.qty}" data-f="qty" aria-label="Quantity">
        <button class="x" data-del="${i}" aria-label="Remove item">×</button>
      </div>`).join("");
  };
  drawItems();
  itemsEl.addEventListener("input", (e) => {
    const row = e.target.closest(".item-row"); if (!row) return;
    const it = draftItems[+row.dataset.i];
    if (e.target.dataset.f === "name") it.name = e.target.value;
    else it.qty = Math.max(1, parseInt(e.target.value, 10) || 1);
  });
  itemsEl.addEventListener("click", (e) => {
    const d = e.target.closest("[data-del]"); if (!d) return;
    draftItems.splice(+d.dataset.del, 1);
    if (!draftItems.length) draftItems.push({ name: "", qty: 1 });
    drawItems();
  });
  $("#add").onclick = () => { draftItems.push({ name: "", qty: 1 }); drawItems(); itemsEl.lastElementChild.querySelector("input").focus(); };
  $("#mgr").onclick = () => setTab("projects");
  view.querySelectorAll('input[name="ret"]').forEach((r) => r.addEventListener("change", () => { $("#retDate").hidden = r.value === "sem" && r.checked; }));

  $("#submit").onclick = (ev) => busy(ev.currentTarget, async () => {
    const projSel = $("#proj");
    if (!projSel) throw new Error("Choose a project first. Add one under My projects.");
    const items = draftItems.filter((i) => i.name.trim());
    if (!items.length) throw new Error("Add at least one item.");
    const useSem = view.querySelector('input[name="ret"]:checked')?.value === "sem";
    const date = useSem ? sem : $("#retDate").value;
    if (!date || date < todayStr()) throw new Error("Choose a return date that isn't in the past.");
    const r = await api("/api/loans", { method: "POST", body: { projectId: +projSel.value, expectedReturnDate: date, items } });
    draftItems = [{ name: "", qty: 1 }];
    toast(`Submitted ${r.loanId}. Show it at the counter.`);
    setTab("mine");
  });
}

// ---------- My loans ----------
async function renderMine() {
  if (!needMe()) return;
  const me = store.me;
  const loans = await api(`/api/loans`);
  const today = todayStr();
  view.innerHTML = `
    <div class="row"><h2 class="grow">My loans</h2><button class="btn" id="reload">Refresh</button></div>
    ${closedBanner()}
    ${loans.length ? "" : `<div class="card empty">No loans yet.</div>`}
    ${loans.map((l) => {
      const canReq = l.status === "Issued" && l.request_status !== "Open";
      const overdue = l.status === "Issued" && l.expected_return_date < today;
      const req = l.request_status ? `
        <div class="req ${esc(l.request_status)}">
          <b>${l.request_type === "Return" ? "Return request" : "Edit request"}: ${esc(l.request_status.toLowerCase())}</b>
          ${l.request_type === "Edit" && l.requested_return_date ? `<br>New return date: ${fmtDate(l.requested_return_date)}` : ""}
          ${l.request_note ? `<br>${esc(l.request_note)}` : ""}
          ${l.request_status === "Open" ? `<div class="btns"><button class="btn danger" data-cancel="${esc(l.id)}">Cancel request</button></div>` : ""}
        </div>` : "";
      return `
      <div class="card">
        <div class="loan-head"><span class="loan-id">${esc(l.id)}</span><span class="pill ${esc(l.status)}">${esc(l.status)}</span></div>
        <div class="muted small">${esc(l.module_code)}${l.project_code ? " · " + esc(l.project_code) : ""} · return by <span class="${overdue ? "overdue" : ""}">${fmtDate(l.expected_return_date)}</span></div>
        <ul class="items">${l.items.map((i) => `<li>${esc(i.name)}${i.qty > 1 ? " ×" + i.qty : ""}${i.status !== l.status ? ` <span class="pill ${esc(i.status)}">${esc(i.status)}</span>` : ""}</li>`).join("")}</ul>
        ${l.items[0]?.issued_by && l.items[0].status !== "Rejected" ? `<div class="muted small" style="margin-top:6px">Issued by ${esc(l.items[0].issued_by)}</div>` : ""}
        ${req}
        ${l.status === "Pending" ? `<div class="btns"><button class="btn danger" data-cancelloan="${esc(l.id)}">Cancel loan</button></div>` : ""}
        ${canReq ? `<div class="btns"><button class="btn" data-edit="${esc(l.id)}">Request edit</button><button class="btn" data-ret="${esc(l.id)}">Request to return</button></div>` : ""}
      </div>`;
    }).join("")}`;

  $("#reload").onclick = render;
  view.onclick = (e) => {
    const t = e.target.closest("button"); if (!t) return;
    const loan = loans.find((l) => l.id === (t.dataset.edit || t.dataset.ret || t.dataset.cancel || t.dataset.cancelloan));
    if (!loan) return;
    if (t.dataset.cancelloan) {
      if (!confirm(`Cancel ${loan.id}?`)) return;
      return busy(t, async () => { await api(`/api/loans/${loan.id}/cancel`, { method: "POST" }); toast("Loan cancelled."); render(); });
    }
    if (t.dataset.cancel) return busy(t, async () => { await api(`/api/loans/${loan.id}/request/cancel`, { method: "POST" }); toast("Request cancelled."); render(); });
    const isEdit = !!t.dataset.edit;
    dialog(`
      <h3>${isEdit ? "Request edit" : "Request to return"} · ${esc(loan.id)}</h3>
      ${isEdit
        ? `<label>New return date (optional)</label><input type="date" name="date" min="${todayStr()}" value="${esc(loan.expected_return_date)}">`
        : `<p class="muted small">Bring the items to the counter. The technician will check them in.</p>`}
      <label>Note ${isEdit ? "(what should change?)" : "(optional)"}</label><textarea name="note" maxlength="500"></textarea>
      <div class="btns"><button class="btn" value="cancel" formnovalidate>Cancel</button><button class="btn primary">Send</button></div>`,
      async (fd) => {
        const date = fd.get("date");
        await api(`/api/loans/${loan.id}/request`, { method: "POST", body: {
          type: isEdit ? "Edit" : "Return", note: fd.get("note") || "",
          newReturnDate: isEdit && date && date !== loan.expected_return_date ? date : "",
        } });
        toast("Request sent to the technician.");
        render();
        return true;
      });
  };
}

// ---------- My projects ----------
async function renderProjects() {
  if (!needMe()) return;
  const me = store.me;
  const projects = await api(`/api/projects`);
  view.innerHTML = `
    <h2>My projects</h2>
    <p class="muted small">Save each project once, then pick it when you borrow.</p>
    ${projects.map((p) => `
      <div class="card">
        <h3>${esc(p.title)}</h3>
        <div class="muted small">Project code: ${esc(p.project_code) || "—"}</div>
        <div class="muted small">Supervisor: ${esc(p.supervisor_name) || "—"}${p.supervisor_email ? " · " + esc(p.supervisor_email) : ""}</div>
        <div class="btns"><button class="btn" data-edit="${p.id}">Edit</button><button class="btn danger" data-arch="${p.id}">Archive</button></div>
      </div>`).join("")}
    <button class="btn primary block" id="addProj">+ Add project</button>`;

  const form = (p = {}) => dialog(`
    <h3>${p.id ? "Edit project" : "Add project"}</h3>
    <label>Module / project name *</label><input name="title" required maxlength="80" value="${esc(p.title)}" placeholder="e.g. CDE2310">
    <label>Project code</label><input name="projectCode" maxlength="40" value="${esc(p.project_code)}">
    <label>Supervisor name</label><input name="supervisorName" maxlength="80" value="${esc(p.supervisor_name)}">
    <label>Supervisor email</label><input name="supervisorEmail" type="email" maxlength="254" value="${esc(p.supervisor_email)}">
    <div class="btns"><button class="btn" value="cancel" formnovalidate>Cancel</button><button class="btn primary">Save</button></div>`,
    async (fd) => {
      const body = Object.fromEntries(fd.entries());
      await api(p.id ? `/api/projects/${p.id}` : "/api/projects", { method: p.id ? "PUT" : "POST", body });
      toast("Project saved.");
      render();
      return true;
    });

  $("#addProj").onclick = () => form();
  view.onclick = (e) => {
    const t = e.target.closest("button"); if (!t) return;
    if (t.dataset.edit) form(projects.find((p) => p.id === +t.dataset.edit));
    if (t.dataset.arch) {
      const p = projects.find((x) => x.id === +t.dataset.arch);
      if (!confirm(`Archive "${p.title}"? Existing loans keep their details.`)) return;
      busy(t, async () => { await api(`/api/projects/${p.id}/archive`, { method: "POST" }); toast("Archived."); render(); });
    }
  };
}

// ---------- Technician counter ----------
let counterTimer;
let stuQuery = "";
async function renderCounter() {
  clearInterval(counterTimer);
  const tech = store.tech;
  if (!tech || !tech.token) {
    view.innerHTML = `
      <h2>Counter</h2>
      <div class="card">
        <p class="muted small">For lab technicians only. We'll email you a 6-digit code.</p>
        <label>Your technician email</label><input id="tEmail" type="email" autocomplete="email" placeholder="name@nus.edu.sg" value="${esc(tech?.email)}">
        <div class="btns"><button class="btn primary" id="tSend">Email me a code</button></div>
        <div id="codeBox" hidden>
          <label>Code from the email</label><input id="tCode" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="123456">
          <p class="muted small" id="devNote"></p>
          <div class="btns"><button class="btn primary" id="tVerify">Sign in</button></div>
        </div>
      </div>`;
    $("#tSend").onclick = (ev) => busy(ev.currentTarget, async () => {
      const email = $("#tEmail").value.trim().toLowerCase();
      if (!email) throw new Error("Enter your email.");
      const r = await api("/api/tech/login/start", { method: "POST", body: { email } });
      store.tech = { email };
      $("#codeBox").hidden = false;
      $("#devNote").textContent = r.devCode ? `Test mode, no email sent. Code: ${r.devCode}` : "Check your inbox (and junk folder). The code lasts 10 minutes.";
      $("#tCode").focus();
    });
    $("#tVerify").onclick = (ev) => busy(ev.currentTarget, async () => {
      const email = $("#tEmail").value.trim().toLowerCase();
      const r = await api("/api/tech/login/verify", { method: "POST", body: { email, code: $("#tCode").value } });
      store.tech = { token: r.token, name: r.name, email: r.email };
      render();
    });
    return;
  }
  let data;
  try {
    data = await api("/api/tech/overview");
  } catch (e) {
    if (e.status === 401) { store.tech = { email: tech.email }; toast(e.message, true); return renderCounter(); }
    throw e;
  }
  const { pending, requests, outstanding, today } = data;
  const itemsList = (its) => `<ul class="items">${its.map((i) => `<li>${esc(i.name)}${i.qty > 1 ? " ×" + i.qty : ""}</li>`).join("")}</ul>`;
  view.innerHTML = `
    <div class="row"><h2 class="grow">Counter</h2><button class="btn" id="reload">Refresh</button></div>
    <div class="muted small">Signed in as ${esc(tech.name)} · <button class="link" id="tOut">sign out</button></div>

    <div class="section-title">Waiting for confirmation (${pending.length})</div>
    ${pending.length ? "" : `<div class="card empty">Nothing waiting.</div>`}
    ${pending.map((l) => `
      <div class="card">
        <div class="loan-head"><span class="loan-id">${esc(l.id)}</span><span class="muted small">${new Date(l.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span></div>
        <div><b>${esc(l.student_name)}</b> <span class="muted small">${esc(l.student_matric)} · ${esc(l.student_email)}</span></div>
        ${l.student_verified ? "" : `<div class="banner small" style="margin:8px 0">First loan: check the student card matches <b>${esc(l.student_name)}</b> · <b>${esc(l.student_matric)}</b>.</div>`}
        <div class="muted small">${esc([l.module_code, l.project_code, l.supervisor_name].filter(Boolean).join(" · "))} · return by ${fmtDate(l.expected_return_date)}</div>
        ${itemsList(l.items.filter((i) => i.status === "Pending"))}
        <div class="btns"><button class="btn danger" data-act="Reject" data-loan="${esc(l.id)}">Reject</button><button class="btn primary" data-act="Confirm" data-loan="${esc(l.id)}" ${l.student_verified ? "" : 'data-idcheck="1"'}>${l.student_verified ? "Confirm &amp; issue" : "Card checked · issue"}</button></div>
      </div>`).join("")}

    <div class="section-title">Student requests (${requests.length})</div>
    ${requests.length ? "" : `<div class="card empty">No open requests.</div>`}
    ${requests.map((l) => `
      <div class="card">
        <div class="loan-head"><span class="loan-id">${esc(l.id)}</span><span class="pill Pending">${l.request_type === "Return" ? "Return" : "Edit"}</span></div>
        <div><b>${esc(l.student_name)}</b> <span class="muted small">${esc(l.student_matric)} · ${esc(l.student_email)}</span></div>
        <div class="muted small">Currently due ${fmtDate(l.expected_return_date)}</div>
        ${itemsList(l.items.filter((i) => i.status === "Issued"))}
        <div class="req">${l.request_type === "Edit" && l.requested_return_date && l.requested_return_date !== l.expected_return_date ? `New return date: <b>${fmtDate(l.requested_return_date)}</b><br>` : ""}${esc(l.request_note) || '<span class="muted">No note</span>'}</div>
        <div class="btns"><button class="btn danger" data-act="DeclineRequest" data-loan="${esc(l.id)}">Decline</button><button class="btn primary" data-act="AcceptRequest" data-loan="${esc(l.id)}">${l.request_type === "Return" ? "Accept · all returned" : "Accept"}</button></div>
      </div>`).join("")}

    <div class="section-title">Students</div>
    <div class="card">
      <div class="row"><input id="stuQ" class="grow" placeholder="Matric no., email or name" value="${esc(stuQuery)}"><button class="btn" id="stuGo">Find</button></div>
      <div id="stuRes"></div>
    </div>

    <div class="section-title">Out on loan (${outstanding.length})</div>
    <div class="card">
      ${outstanding.length ? "" : `<div class="empty">Nothing out right now.</div>`}
      ${outstanding.map((i) => `
        <div class="out-item">
          <div><b>${esc(i.name)}${i.qty > 1 ? " ×" + i.qty : ""}</b><div class="muted small">${esc(i.student_name)} (${esc(i.student_matric)}) · ${esc(i.loan_id)} · ${esc(i.module_code)}</div></div>
          <div class="small ${i.expected_return_date < today ? "overdue" : "muted"}">Due ${fmtDate(i.expected_return_date)}</div>
          <div class="btns">
            <button class="btn good" data-close="Returned" data-item="${i.id}">Returned</button>
            <button class="btn danger" data-close="Lost" data-item="${i.id}">Lost</button>
            <button class="btn danger" data-close="Damaged" data-item="${i.id}">Damaged</button>
          </div>
        </div>`).join("")}
    </div>`;

  $("#reload").onclick = render;
  const findStudents = async () => {
    stuQuery = $("#stuQ").value.trim();
    const box = $("#stuRes");
    if (stuQuery.length < 3) { box.innerHTML = `<p class="muted small">Type at least 3 characters.</p>`; return; }
    const rows = await api(`/api/tech/students?q=${encodeURIComponent(stuQuery)}`);
    box.innerHTML = rows.length ? rows.map((s) => `
      <div class="out-item">
        <div><b>${esc(s.name)}</b><div class="muted small">${esc(s.matric)} · ${esc(s.email)}</div></div>
        <div class="small">${s.verified_at ? '<span class="pill Issued">ID checked</span>' : '<span class="pill Pending">ID not checked</span>'}</div>
        <div class="btns">
          ${s.verified_at ? "" : `<button class="btn" data-sverify="${s.id}">Card checked</button>`}
          <button class="btn danger" data-sreset="${s.id}" data-sname="${esc(s.name)}">Reset sign-in</button>
        </div>
      </div>`).join("") : `<p class="muted small">No students found.</p>`;
  };
  $("#stuGo").onclick = (ev) => busy(ev.currentTarget, findStudents);
  $("#stuQ").onkeydown = (ev) => { if (ev.key === "Enter") busy($("#stuGo"), findStudents); };
  if (stuQuery.length >= 3) busy(null, findStudents);
  $("#tOut").onclick = async () => { try { await api("/api/tech/logout", { method: "POST" }); } catch {} store.tech = { email: tech.email }; render(); };
  view.onclick = (e) => {
    const t = e.target.closest("button"); if (!t) return;
    if (t.dataset.act) {
      if ((t.dataset.act === "Reject" || t.dataset.act === "DeclineRequest") && !confirm(`${t.textContent.trim()} ${t.dataset.loan}?`)) return;
      busy(t, async () => { await api("/api/tech/action", { method: "POST", body: { action: t.dataset.act, loanId: t.dataset.loan, idChecked: !!t.dataset.idcheck } }); toast("Done."); render(); });
    }
    if (t.dataset.sverify) {
      busy(t, async () => { await api(`/api/tech/students/${t.dataset.sverify}/verify`, { method: "POST" }); toast("Marked as ID checked."); render(); });
    }
    if (t.dataset.sreset) {
      if (!confirm(`Reset sign-in for ${t.dataset.sname}? Check their student card first. Their PIN and Face ID / fingerprint will be removed.`)) return;
      busy(t, async () => {
        const r = await api(`/api/tech/students/${t.dataset.sreset}/reset`, { method: "POST" });
        dialog(`<h3>Give this code to the student</h3><p style="font-size:40px;font-weight:700;letter-spacing:6px;text-align:center;margin:10px 0">${esc(r.setupCode)}</p>
          <p class="muted small">Valid for ${r.validMinutes} minutes. They sign in with their email, enter this code, and choose a new PIN.</p>
          <div class="btns"><button class="btn primary" value="cancel" formnovalidate>Done</button></div>`, async () => true);
      });
    }
    if (t.dataset.close) {
      if (t.dataset.close !== "Returned" && !confirm(`Mark this item as ${t.dataset.close}?`)) return;
      busy(t, async () => { await api("/api/tech/action", { method: "POST", body: { action: "Close", outcome: t.dataset.close, itemIds: [+t.dataset.item] } }); toast(`Marked ${t.dataset.close.toLowerCase()}.`); render(); });
    }
  };
  // light auto-refresh while the counter is open
  counterTimer = setInterval(() => { if (tab === "counter" && !$("#dlg").open && document.visibilityState === "visible" && document.activeElement?.id !== "stuQ") render(); }, 30000);
}

// ---------- boot ----------
(async () => {
  try { config = await api("/api/config"); } catch {}
  if (config.labName) { $("#appName").textContent = config.labName; document.title = config.labName; }
  if (store.me?.token) {
    try { store.me = { ...(await api("/api/students/me")), token: store.me.token }; }
    catch (e) { if (e.status === 401) signOutLocal(); }
  } else if (store.me) {
    signOutLocal(); // saved by an older version without a sign-in token
  }
  updateWho();
  const h = location.hash.slice(1);
  setTab(["new", "mine", "projects", "counter"].includes(h) ? h : "new");
})();
