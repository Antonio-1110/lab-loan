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
  }
  const res = await fetch(path, { ...opts, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  let data = {};
  try { data = await res.json(); } catch {}
  if (!res.ok) {
    // a student whose record is gone (or never existed) gets sent back to sign-in
    if (res.status === 401 && !path.startsWith("/api/tech")) { store.me = null; updateWho(); }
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
    if (submitter && submitter.value === "cancel") return;
    ev.preventDefault();
    const ok = await busy(submitter, () => onSubmit(new FormData(form)));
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
$("#btnWho").addEventListener("click", () => { if (confirm("Sign out on this device?")) { store.me = null; updateWho(); render(); } });

function updateWho() {
  const me = store.me, b = $("#btnWho");
  b.hidden = !me;
  if (me) b.textContent = me.name.split(" ")[0] + " · sign out";
}

const NUS_EMAIL = /^[a-z0-9._%+-]+@u\.nus\.edu$/i;

function askWho(required = false) {
  const cancel = required ? "" : '<button class="btn" value="cancel" formnovalidate>Cancel</button>';
  dialog(`
    <h3>Sign in</h3>
    <label>NUS student email</label>
    <input name="email" type="email" required autocomplete="email" placeholder="e0123456@u.nus.edu" value="${esc(store.me?.email)}">
    <p class="muted small">Use your school email ending in <b>@u.nus.edu</b>.</p>
    <div class="btns">${cancel}<button class="btn primary">Continue</button></div>`,
    async (fd) => {
      const email = fd.get("email").trim().toLowerCase();
      if (!NUS_EMAIL.test(email)) { toast("Use your NUS student email, e.g. e0123456@u.nus.edu.", true); return false; }
      const r = await api("/api/students/lookup", { method: "POST", body: { email } });
      if (r.registered) { signedIn(r.student); return true; }
      setTimeout(() => askRegister(email), 0);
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
    <p class="muted small">Starts with A, 7 digits, ends with a letter. Found on your student card.</p>
    <div class="btns"><button class="btn" value="cancel" formnovalidate>Back</button><button class="btn primary">Register</button></div>`,
    async (fd) => {
      const matric = fd.get("matric").trim().toUpperCase().replace(/\s/g, "");
      if (!/^A\d{7}[A-Z]$/.test(matric)) { toast("Matriculation number should look like A0123456X.", true); return false; }
      const r = await api("/api/students/register", { method: "POST", body: { email, name: fd.get("name").trim(), matric } });
      signedIn(r.student);
      toast("Registered. Welcome!");
      return true;
    });
  $("#dlgForm").querySelector('[value="cancel"]').onclick = (ev) => { ev.preventDefault(); $("#dlg").close(); askWho(!store.me); };
}

function signedIn(student) {
  store.me = student;
  updateWho();
  render();
}

function needMe() {
  if (store.me) return true;
  view.innerHTML = `<div class="card empty"><p>Sign in with your NUS student email to borrow equipment.</p><button class="btn primary" id="go">Sign in</button></div>`;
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
  const projects = await api(`/api/projects?email=${encodeURIComponent(me.email)}`);
  const sem = config.semesterEnd && config.semesterEnd >= todayStr() ? config.semesterEnd : "";
  view.innerHTML = `
    <h2>New loan</h2>
    <p class="muted small">${esc(me.name)} · ${esc(me.matric)} · ${esc(me.email)}</p>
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
    <button class="btn primary block" id="submit">Submit loan</button>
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
    const r = await api("/api/loans", { method: "POST", body: { email: me.email, projectId: +projSel.value, expectedReturnDate: date, items } });
    draftItems = [{ name: "", qty: 1 }];
    toast(`Submitted ${r.loanId}. Show it at the counter.`);
    setTab("mine");
  });
}

// ---------- My loans ----------
async function renderMine() {
  if (!needMe()) return;
  const me = store.me;
  const loans = await api(`/api/loans?email=${encodeURIComponent(me.email)}`);
  const today = todayStr();
  view.innerHTML = `
    <div class="row"><h2 class="grow">My loans</h2><button class="btn" id="reload">Refresh</button></div>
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
        ${canReq ? `<div class="btns"><button class="btn" data-edit="${esc(l.id)}">Request edit</button><button class="btn" data-ret="${esc(l.id)}">Request to return</button></div>` : ""}
      </div>`;
    }).join("")}`;

  $("#reload").onclick = render;
  view.onclick = (e) => {
    const t = e.target.closest("button"); if (!t) return;
    const loan = loans.find((l) => l.id === (t.dataset.edit || t.dataset.ret || t.dataset.cancel));
    if (!loan) return;
    if (t.dataset.cancel) return busy(t, async () => { await api(`/api/loans/${loan.id}/request/cancel`, { method: "POST", body: { email: me.email } }); toast("Request cancelled."); render(); });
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
          email: me.email, type: isEdit ? "Edit" : "Return", note: fd.get("note") || "",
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
  const projects = await api(`/api/projects?email=${encodeURIComponent(me.email)}`);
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
      body.email = me.email;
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
      busy(t, async () => { await api(`/api/projects/${p.id}/archive`, { method: "POST", body: { email: me.email } }); toast("Archived."); render(); });
    }
  };
}

// ---------- Technician counter ----------
let counterTimer;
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
        <div class="muted small">${esc([l.module_code, l.project_code, l.supervisor_name].filter(Boolean).join(" · "))} · return by ${fmtDate(l.expected_return_date)}</div>
        ${itemsList(l.items.filter((i) => i.status === "Pending"))}
        <div class="btns"><button class="btn danger" data-act="Reject" data-loan="${esc(l.id)}">Reject</button><button class="btn primary" data-act="Confirm" data-loan="${esc(l.id)}">Confirm &amp; issue</button></div>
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
  $("#tOut").onclick = async () => { try { await api("/api/tech/logout", { method: "POST" }); } catch {} store.tech = { email: tech.email }; render(); };
  view.onclick = (e) => {
    const t = e.target.closest("button"); if (!t) return;
    if (t.dataset.act) {
      if ((t.dataset.act === "Reject" || t.dataset.act === "DeclineRequest") && !confirm(`${t.textContent.trim()} ${t.dataset.loan}?`)) return;
      busy(t, async () => { await api("/api/tech/action", { method: "POST", body: { action: t.dataset.act, loanId: t.dataset.loan } }); toast("Done."); render(); });
    }
    if (t.dataset.close) {
      if (t.dataset.close !== "Returned" && !confirm(`Mark this item as ${t.dataset.close}?`)) return;
      busy(t, async () => { await api("/api/tech/action", { method: "POST", body: { action: "Close", outcome: t.dataset.close, itemIds: [+t.dataset.item] } }); toast(`Marked ${t.dataset.close.toLowerCase()}.`); render(); });
    }
  };
  // light auto-refresh while the counter is open
  counterTimer = setInterval(() => { if (tab === "counter" && !$("#dlg").open && document.visibilityState === "visible") render(); }, 30000);
}

// ---------- boot ----------
(async () => {
  try { config = await api("/api/config"); } catch {}
  if (config.labName) { $("#appName").textContent = config.labName; document.title = config.labName; }
  if (store.me?.email) {
    try {
      const r = await api("/api/students/lookup", { method: "POST", body: { email: store.me.email } });
      store.me = r.registered ? r.student : null;
    } catch {}
  }
  updateWho();
  const h = location.hash.slice(1);
  setTab(["new", "mine", "projects", "counter"].includes(h) ? h : "new");
})();
