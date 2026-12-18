// The invocation ledger stays script-free. This sibling page renders only the
// owner roster projection; no raw identifiers, event data or task content.
export function ownerRosterPage(nonce: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>SYNAPSE / Gateway workers</title>
<style nonce="${nonce}">
:root{color-scheme:dark;background:#101011;color:#eee7dd;font:100%/1.5 system-ui}
main{margin:5vh auto;max-width:56rem;padding:1rem;overflow-wrap:anywhere}
header,nav,li{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:.75rem}
h1{font:400 clamp(2.2rem,7vw,4rem)/1.08 Didot,serif;margin:2rem 0 .75rem}
p,small,span{color:#cec4b6}strong,#summary{color:#e9b991}
ul{list-style:none;padding:0}li{padding:1rem;border-top:1px solid #685444;background:#1b1b1b}
small{display:block;font-size:.9rem}#summary{font-size:1.25rem}time,small{font-variant-numeric:tabular-nums}
button{min-height:44px;padding:.5rem 1rem;border:1px solid #e4b38c;background:#191919;color:inherit;font:inherit;cursor:pointer}
button:disabled{opacity:.55;cursor:auto}button:focus-visible,#summary:focus{outline:2px solid #e4b38c;outline-offset:4px}
</style></head><body><main>
<header><strong>SYNAPSE / Private gateway</strong><div id="ownerView" hidden><button id="signOut" type="button">Sign out</button></div></header>
<h1>Gateway workers</h1>
<div role="status" aria-atomic="true" tabindex="-1" id="summary">Status unknown</div>
<p>Local scheduler records only. A running job does not prove a provider or process is still online.</p>
<section id="panel" hidden>
<time id="checked"></time>
<ul id="active" aria-label="Running jobs"></ul>
<h2>Recent jobs</h2><ul id="recent"></ul>
<nav aria-label="Recent jobs"><button id="back" type="button">Previous</button><span id="number"></span><button id="more" type="button">Next</button></nav>
<h2>Usage sources</h2>
<p>Gateway bytes are retained output, not tokens. Adapter names describe configuration, not confirmed provider activity.</p>
<p id="history">Completed-turn token counts: unavailable</p>
<p>Provider-reported monetary cost: unavailable<br>Subscription usage: unavailable</p>
</section>
<noscript>Automatic checks and sign-out need JavaScript.</noscript></main>
<script nonce="${nonce}">
"use strict";
const get = id => document.getElementById(id);
const summary = get("summary"), panel = get("panel"), checked = get("checked");
const active = get("active"), recent = get("recent"), back = get("back"), more = get("more");
const signOut = get("signOut"), ownerView = get("ownerView");
let request, expiry, next, ending = false, accessEnded = false, page = 0;
let historyTimer;
function clearTurn() {
  clearTimeout(historyTimer);
  get("history").textContent = "Completed-turn token counts: unavailable";
}
function showTurn(turn, elapsed) {
  clearTurn();
  if (turn?.kind !== "historical" || turn.source !== "opencode" ||
      ![turn.input,turn.output,turn.observed,turn.completed,turn.left].every(Number.isSafeInteger) ||
      turn.input < 0 || turn.output < 0 || turn.input >= 100000 || turn.output >= 100000 ||
      turn.completed <= 0 || turn.completed > turn.observed || turn.left > 15000 || turn.left <= elapsed) return;
  get("history").textContent = "Historical OpenCode turn · not a running job. " +
    turn.input + " input tokens · " + turn.output + " output tokens. Completed " +
    new Date(turn.completed).toLocaleString() + ". Independently checked " +
    new Date(turn.observed).toLocaleString() + ".";
  historyTimer = setTimeout(clearTurn, turn.left - elapsed);
}
function hide(message = "Status unknown") {
  clearTurn();
  clearTimeout(expiry);
  panel.hidden = true;
  summary.textContent = message;
  active.replaceChildren(); recent.replaceChildren();
  checked.textContent = get("number").textContent = "";
  checked.removeAttribute("datetime");
}
function stop() {
  clearTimeout(next);
  request?.abort();
  request = null;
  if (!ending && !accessEnded) hide();
}
signOut.addEventListener("click", async () => {
  if (ending) return;
  ending = true;
  stop();
  hide("Signing out…");
  summary.focus();
  ownerView.hidden = true;
  const ticket = new AbortController(), timeout = setTimeout(() => ticket.abort(), 1800);
  const options = { mode:"same-origin", credentials:"same-origin", cache:"no-store", signal:ticket.signal };
  try {
    const logout = await fetch("/dashboard/logout", {
      ...options, method:"POST", redirect:"manual", referrer:"", referrerPolicy:"same-origin",
      headers:{"Content-Type":"application/x-www-form-urlencoded"}, body:""
    });
    // Manual redirects mask the status. Only the server verifies the exact 303.
    if (ticket.signal.aborted || logout.type !== "opaqueredirect") throw Error();
    const verify = await fetch("/dashboard/roster/state", { ...options, redirect:"error" });
    if (verify.status !== 401 || verify.redirected) throw Error();
    const denied = await verify.json();
    if (ticket.signal.aborted || denied?.state !== "unknown" || Object.keys(denied).length !== 1) throw Error();
    hide("Signed out.");
  } catch {
    hide("Sign-out not confirmed. Close this private window.");
  } finally { clearTimeout(timeout); }
});
ownerView.hidden = false;
function job(row) {
  const li = document.createElement("li"), info = document.createElement("div");
  const title = document.createElement("strong"), detail = document.createElement("small");
  const output = document.createElement("span");
  const task = {agent:"Coding task",command:"Command",interactive:"Interactive process",other:"Other task"}[row.task];
  const adapter = row.adapter === "codex" ? "Codex" : row.adapter === "opencode" ? "OpenCode" : "Other agent";
  title.textContent = row.task === "agent" ? adapter + " · " + task : task;
  const label = row.ended !== null ? "Ended " : row.started !== null ? "Started " : "Queued ";
  detail.textContent = row.lifecycle.replace("_"," ") + " · " + label +
    new Date(row.ended ?? row.started ?? row.created).toLocaleString();
  output.textContent = row.retainedOutput.bytes + " B retained" + (row.retainedOutput.truncated ? " · truncated" : "");
  info.append(title,detail); li.append(info,output);
  return li;
}
async function poll() {
  if (request || ending || accessEnded || document.hidden) return;
  const ticket = request = new AbortController(), start = Date.now(), began = performance.now();
  const timeout = setTimeout(() => { ticket.abort(); if (request === ticket) hide(); }, 1800);
  try {
    const response = await fetch("/dashboard/roster/state" + (page ? "?page=" + page : ""), {
      credentials:"same-origin", mode:"same-origin", cache:"no-store", redirect:"error", signal:ticket.signal
    });
    if (request !== ticket || ticket.signal.aborted) return;
    if ([401,403].includes(response.status)) {
      accessEnded = true;
      hide("Access ended. Status unknown.");
      return;
    }
    if (!response.ok) throw Error();
    const data = await response.json();
    if (request !== ticket || document.hidden || ticket.signal.aborted) return;
    const left = data.left - Math.max(Date.now() - start, performance.now() - began);
    if (data.state !== "ready" || data.page !== page || !Number.isSafeInteger(data.left) ||
        !(left > 0) || data.left > 15000 || Date.now() < start || !Array.isArray(data.running) ||
        data.running.length > 64 || !Array.isArray(data.recent) || data.recent.length > 8) {
      hide(data.state === "stale" ? "Stale · status unknown" : "Status unknown");
      return;
    }
    clearTimeout(expiry);
    expiry = setTimeout(() => { if (!ending) hide("Stale · status unknown"); }, left);
    const text = data.running.length + " running on this gateway";
    if (summary.textContent !== text) summary.textContent = text;
    checked.dateTime = new Date(data.checked).toISOString();
    checked.textContent = "Checked " + new Date(data.checked).toLocaleString();
    active.replaceChildren(...data.running.map(job));
    recent.replaceChildren(...data.recent.map(job));
    if (!data.recent.length) recent.textContent = "No recent jobs on this page.";
    get("number").textContent = "Page " + (page+1) + (data.capped ? " · older jobs omitted" : "");
    back.disabled = page === 0;
    more.disabled = data.next !== page + 1;
    showTurn(data.completedTurn, Math.max(Date.now() - start, performance.now() - began));
    panel.hidden = false;
  } catch { if (request === ticket) hide(); }
  finally {
    clearTimeout(timeout);
    if (request === ticket) {
      request = null;
      if (!ending && !accessEnded) next = setTimeout(poll, 2000);
    }
  }
}
function change(delta) {
  if (ending || page+delta < 0 || page+delta > 15) return;
  stop(); page += delta; summary.focus(); void poll();
}
back.onclick = () => change(-1);
more.onclick = () => change(1);
addEventListener("pagehide", stop);
addEventListener("pageshow", () => { stop(); void poll(); });
document.addEventListener("visibilitychange", () => { stop(); void poll(); });
</script></body></html>`;
}
