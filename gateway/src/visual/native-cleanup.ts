import { createHash, randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { StoragePin } from "./native-namespace.ts";

function direct(db:Database){
  if(!db.query("SELECT 1 WHERE changes()=1").get())refuse();
}
export function storagePin(db:Database,id:string):StoragePin{
  const row=db.query<StoragePin,[string]>("SELECT identity,profile FROM visual_storage_pins WHERE session_id=?").get(id);
  if(!row||!/^[a-f0-9]{64}$/.test(row.identity)||(row.profile!==null&&!/^[a-f0-9]{64}$/.test(row.profile)))refuse();
  return row;
}
export function samePin(db:Database,id:string,pin:StoragePin){
  const current=storagePin(db,id);
  return current.identity===pin.identity&&current.profile===pin.profile;
}

// A partial creation is a retained namespace even without a session row.
// Reusing the hold table also keeps existing stopped-database rollback guards
// fail-closed. Admission is released in the session-open transaction only.
export function reserveNamespace(db:Database,id:string){
  if(db.inTransaction)refuse();
  const attempt=randomUUID();
  const identity=createHash("sha256").update("create:"+attempt).digest("hex");
  const held=()=>db.query("SELECT 1 FROM visual_native_cleanup_holds WHERE session_id=? AND attempt=? AND identity=?")
    .get(id,attempt,identity);
  db.run("INSERT INTO visual_native_cleanup_holds VALUES (?,?,?)",[id,attempt,identity]);
  direct(db);
  if(!held()||db.inTransaction)refuse();
  let created:string|undefined;
  function publish(value:string){
    if(created||!held()||db.inTransaction)refuse();
    db.run("INSERT INTO visual_storage_pins(session_id,identity) VALUES (?,?)",[id,value]);
    direct(db);
    if(db.inTransaction||!held()||!samePin(db,id,{identity:value,profile:null}))refuse();
    created=value;
  }
  function release(){
    if(!created||!db.inTransaction||!held()||!samePin(db,id,{identity:created,profile:null}))refuse();
    db.run("DELETE FROM visual_native_cleanup_holds WHERE session_id=? AND attempt=? AND identity=?",[id,attempt,identity]);
    direct(db);
    if(db.query("SELECT 1 FROM visual_native_cleanup_holds WHERE session_id=?").get(id)||
       !samePin(db,id,{identity:created,profile:null}))refuse();
  }
  function abandon(remove:(pin:string)=>void){
    if(!created||db.inTransaction)return;
    db.transaction(()=>{
      if(!held()||!created||db.query("SELECT 1 FROM visual_sessions WHERE id=?").get(id)||
         !samePin(db,id,{identity:created,profile:null}))refuse();
      remove(created);
      release();
      db.run("DELETE FROM visual_storage_pins WHERE session_id=?",[id]);direct(db);
    }).immediate();
  }
  return {publish,release,abandon};
}
type Session = Readonly<{
  id: string; owner_sub: string; access_profile: string; generation: number;
  gateway_id: string | null; created_at: number; expires_at: number;
}>;
type Launch = Readonly<{
  session_id: string; session_generation: number; gateway_id: string; token: string;
  admitted_at: number; state: string; verified_at: number | null; cleaned_at: number | null;
}>;

function refuse(): never {
  throw new Error("native cleanup requires reconciliation");
}

// The only authority to finish is a fresh direct insert by this invocation.
// A surviving hold is evidence for manual reconciliation, never a restart token.
// Previous gateway versions do not understand holds: exclude old writers and
// block rollback until all holds have been reconciled.
export function nativeCleanupIntent(db: Database, host: string, session: Session, launch: Launch, stage:()=>string|null) {
  const { id, owner_sub: owner, generation, gateway_id: gateway, created_at: created, expires_at: expires } = session;
  const { token, admitted_at: admitted, verified_at: verified } = launch;
  if (db.inTransaction || session.access_profile !== "owner" || !owner || !gateway ||
      launch.session_id !== id || launch.session_generation !== generation || launch.gateway_id !== gateway ||
      !Number.isSafeInteger(generation) || generation < 1 || !/^[a-f0-9]{32}$/.test(token) ||
      launch.state !== "verified" || launch.cleaned_at !== null || verified === null ||
      ![created, expires, admitted, verified].every(Number.isSafeInteger) ||
      created < 0 || expires <= created || admitted < created || verified < admitted || verified > Date.now()) refuse();

  const storage = storagePin(db,id);
  const attempt = randomUUID();
  const pin = [id, generation, gateway, token, admitted, verified, owner, created, expires];
  let identity: string;
  const match = `FROM visual_native_launches l JOIN visual_sessions s ON s.id=l.session_id
    WHERE l.session_id=? AND l.session_generation=? AND l.gateway_id=? AND l.token=?
      AND l.admitted_at=? AND l.verified_at=? AND l.state='verified'
      AND s.owner_sub=? AND s.created_at=? AND s.expires_at=? AND s.access_profile='owner'
      AND s.generation=l.session_generation AND s.gateway_id=l.gateway_id
      AND s.worker_id IS NULL AND s.worker_pid IS NULL
      AND (s.status IN ('closed','revoked','failed','expired','stale')
        OR (s.status='open' AND (s.gateway_id<>? OR s.expires_at<=?)))`;
  const noHold = "NOT EXISTS (SELECT 1 FROM visual_native_cleanup_holds WHERE session_id=l.session_id)";
  const held = `EXISTS (SELECT 1 FROM visual_native_cleanup_holds
    WHERE session_id=l.session_id AND attempt=? AND identity=?)`;
  const events = `(SELECT count(*) FROM visual_session_events
    WHERE session_id=l.session_id AND kind='session.native_cleanup_completed')`;
  const pending = `${match} AND l.cleaned_at IS NULL AND ${events}=0`;
  const args = () => [...pin, host, Date.now()];
  const exact = () => samePin(db,id,storage)&&stage()==="verified"&&db.query(`SELECT 1 ${pending} AND ${held}`).get(...args(), attempt, identity);
  // Bun run().changes can include trigger effects. SQL changes() is direct only.
  const direct = () => { if (!db.query("SELECT 1 WHERE changes()=1").get()) refuse(); };
  if (stage()!=="verified"||!db.query(`SELECT 1 ${pending} AND ${noHold}`).get(...args())) refuse();
  let claimed=false,started=false,finished=false;

  function check() {
    if (!claimed || db.inTransaction || !exact()) refuse();
  }
  function claim() {
    if (claimed || db.inTransaction || !samePin(db,id,storage) || stage()!=="verified") refuse();
    // Commit to both identities without duplicating tokens, paths or owner data.
    identity = createHash("sha256").update(JSON.stringify(["native-cleanup-v1", ...pin, storage])).digest("hex");
    db.run(`INSERT INTO visual_native_cleanup_holds(session_id,attempt,identity)
      SELECT l.session_id,?,? ${pending} AND ${noHold}`, [attempt, identity, ...args()]);
    direct();
    claimed = true;
    check();
  }
  function complete(record: () => void) {
    if(!finished)refuse();
    check();
    db.transaction(() => {
      const now = Date.now();
      if (now < verified! || !exact()) refuse();
      db.run("UPDATE visual_native_launches SET cleaned_at=? WHERE session_id=? AND cleaned_at IS NULL", [now, id]);
      direct();
      record();
      direct();
      db.run("UPDATE visual_sessions SET last_error=NULL WHERE id=? AND last_error LIKE 'temp cleanup:%'", [id]);
      db.run("DELETE FROM visual_native_cleanup_holds WHERE session_id=? AND attempt=? AND identity=?", [id, attempt, identity]);
      direct();
      if (stage()!=="completed"||!samePin(db,id,storage)||!db.query(`SELECT 1 ${match} AND l.cleaned_at=? AND ${events}=1 AND ${noHold}`).get(...args(), now)) refuse();
    }).immediate();
  }
  function mutate(remove:()=>void){
    if(started)refuse();
    check();
    started=true;
    // The hold committed separately. Serialize SQL writers across the short
    // disposition phase; a killed process cannot roll back that earlier hold.
    db.transaction(()=>{
      if(!exact())refuse();
      remove();
      if(!exact())refuse();
    }).immediate();
    finished=true;
  }
  return { storage, claim, check, mutate, complete };
}
