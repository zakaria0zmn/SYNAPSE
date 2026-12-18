import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { generatePassphrase } from "../src/config.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
function init(root:string, ...args:string[]) {
  return spawnSync(process.execPath, ["run", cli, "init", ...args], {
    cwd:root, env:{...process.env, BRIDGE_CONFIG:join(root,"DO-NOT-USE.json")}, encoding:"utf8", timeout:15000,
  });
}

test("public init creates a real restricted lab; no service or credential is printed", () => {
  const root=mkdtempSync(join(tmpdir(),"synapse-public-init-"));
  try {
    expect(init(root).status).not.toBe(0);
    const file=join(root,"new","gateway.json");
    const result=init(root,"--config",file);
    expect(result.status).toBe(0);
    const original=readFileSync(file,"utf8");
    const c=JSON.parse(original);
    expect(c).toMatchObject({lab:true,accessProfile:"workspace",host:"127.0.0.1",agents:{},
      workspaces:{scratch:{readOnly:true,allowExec:false}}});
    expect(c.ownerPassphrase.startsWith("$argon2id$")).toBe(true);
    expect(result.stdout+result.stderr).not.toMatch(/Passphrase \(shown|Save this private passphrase|\$argon2|lb_[a-zA-Z0-9_-]{20,}/i);
    if (process.platform!=="win32") expect(statSync(file).mode & 0o077).toBe(0);
    expect(init(root,"--config",file).status).not.toBe(0);
    expect(readFileSync(file,"utf8")).toBe(original);
    expect(init(root,"--config",join(root,"bad.json"),"--profile","unknown").status).not.toBe(0);
    expect(init(root,"--config",join(root,"bad.json"),"--show-passphrase").status).not.toBe(0);
  } finally {rmSync(root,{recursive:true,force:true});}
},45000);

test("selecting broader profiles must be deliberate", () => {
  const root=mkdtempSync(join(tmpdir(),"synapse-public-profile-"));
  try {
    for(const profile of ["workspace","owner"]) {
      const file=join(root,profile,"gateway.json");
      expect(init(root,"--config",file,"--profile",profile).status).toBe(0);
      const c=JSON.parse(readFileSync(file,"utf8"));
      expect(c).toMatchObject({lab:false,accessProfile:profile,host:"127.0.0.1",agents:{}});
      if(profile==="workspace") expect(c.workspaces.scratch).toMatchObject({readOnly:true,allowExec:false});
    }
    expect(generatePassphrase()).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(generatePassphrase()).not.toBe(generatePassphrase());
  } finally {rmSync(root,{recursive:true,force:true});}
},45000);
