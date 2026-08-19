#!/usr/bin/env node
// Now SDK Fluent extraction pipeline: instance app OR existing repo -> Fluent source -> git push.
// Usage:
//   node extract.mjs --mode instance --sysid <sys_id> --alias <alias> --appDir <dir> --packageName <name> --gitRemote <url>
//   node extract.mjs --mode repo --repoPath <path> --alias <alias> --appDir <dir> --packageName <name> --gitRemote <url>
// Flags:
//   --preserveHistory   don't wipe .git between cycles / re-runs; commit incrementally on top of it
//   --allowPush         push even if the host/secret scan found something (default: commit locally, don't push)
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));

function argVal(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
}
function argFlag(name) {
  return process.argv.includes(`--${name}`);
}

function sh(cmd, args, opts = {}) {
  console.log(`[extract] $ ${cmd} ${args.join(' ')}`);
  // maxBuffer default (Node) is 1MB — debug-heavy SDK output blows past that easily, and spawnSync
  // responds by silently SIGTERM-ing the child with no error text. Set it generous so a real failure
  // is never mistaken for a truncated-output crash.
  const res = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024, ...opts });
  // Strip ANSI color codes once, centrally — every downstream parser gets plain text. A previous
  // version of this script parsed build output for color codes and missed a match because of it;
  // don't repeat that per-parser.
  const out = ((res.stdout || '') + (res.stderr || '')).replace(/\x1b\[[0-9;]*m/g, '');
  console.log(out);
  if (res.error) console.log(`[extract] spawn error: ${res.error.message}`);
  if (res.signal) console.log(`[extract] child killed by signal: ${res.signal}`);
  return { code: res.status, signal: res.signal, out };
}

const mode = argVal('mode');
const sysId = argVal('sysid');
const repoPath = argVal('repoPath');
const alias = argVal('alias');
const packageName = argVal('packageName');
// Always a new folder next to this script, named after the app, unless --appDir explicitly overrides.
const appDir = argVal('appDir', packageName ? path.join(scriptDir, packageName) : undefined);
const gitRemote = argVal('gitRemote');
const maxCycles = parseInt(argVal('maxCycles', '10'), 10);
const preserveHistory = argFlag('preserveHistory');
const allowPush = argFlag('allowPush');

if (!appDir || !alias || !packageName) {
  console.error('Required: --appDir --alias --packageName');
  process.exit(1);
}
if (mode === 'instance' && !sysId) { console.error('--sysid required for --mode instance'); process.exit(1); }
if (mode === 'repo' && !repoPath) { console.error('--repoPath required for --mode repo'); process.exit(1); }
if (mode !== 'instance' && mode !== 'repo') { console.error('--mode must be "instance" or "repo"'); process.exit(1); }

// Known SDK limitation, confirmed against a real instance: AI Agent Framework (sn_aia_*) records make
// transform throw (StringLiteralShape.parseJson in the aiaf plugin chokes on a plain-text field it
// expects to be JSON5). Anything else that fails (at transform OR build time) is handled reactively:
// the whole table is dropped and the pipeline is re-run from a clean `init` — coarser than per-record,
// but per-record exclusion isn't something this tool supports, and re-running from a clean init avoids
// carrying over partially-generated state between attempts.
//
// This is a seed list, not a claim of completeness — it grows as new apps surface new SDK limitations.
// It does NOT cover the app's own data problems (bad hostnames, secrets) — that's scanForHostsAndSecrets
// below, a separate concern: this list is "the SDK can't build it," that scan is "should this ship."
const KNOWN_UNSUPPORTED_TABLE_PREFIXES = ['sn_aia_'];
const excludedTables = new Set();
const quarantineLog = [];

const gitBackupDir = path.join(path.dirname(appDir), `.git-backup-${path.basename(appDir)}`);

function freshInit() {
  if (preserveHistory && existsSync(path.join(appDir, '.git'))) {
    rmSync(gitBackupDir, { recursive: true, force: true });
    renameSync(path.join(appDir, '.git'), gitBackupDir);
  }
  rmSync(appDir, { recursive: true, force: true });
  mkdirSync(appDir, { recursive: true });
  if (preserveHistory && existsSync(gitBackupDir)) {
    renameSync(gitBackupDir, path.join(appDir, '.git'));
  }
  const fromArg = mode === 'instance' ? sysId : repoPath;
  let r = sh('npx', ['@servicenow/sdk', 'init', '--from', fromArg, '--auth', alias, '--packageName', packageName], { cwd: appDir });
  if (r.code !== 0) { console.error('[extract] init failed'); process.exit(1); }
  r = sh('npm', ['install'], { cwd: appDir });
  if (r.code !== 0) { console.error('[extract] npm install failed'); process.exit(1); }
}

function discoverTables() {
  const updateDir = path.join(appDir, 'metadata', 'update');
  const tables = new Set();
  for (const file of existsSync(updateDir) ? readdirSync(updateDir) : []) {
    const m = file.match(/^(.+)_[a-f0-9]{32}\.xml$/);
    if (m) tables.add(m[1]);
  }
  return tables;
}

// Runs transform against the current exclusion set, reactively dropping whole tables (confirmed via
// an actual "ERROR: Transform failed" match only — never a guess) until it succeeds or gives up.
// Returns true on success, false if it could not converge within maxCycles.
function runTransform() {
  const allTables = discoverTables();
  for (const t of allTables) {
    if (KNOWN_UNSUPPORTED_TABLE_PREFIXES.some((p) => t.startsWith(p)) && !excludedTables.has(t)) {
      excludedTables.add(t);
      quarantineLog.push({ table: t, reason: 'known-unsupported-table' });
      console.log(`[extract] excluding table "${t}" up front (known Fluent-transform limitation)`);
    }
  }

  for (let attempt = 1; attempt <= maxCycles; attempt++) {
    const tablesToTransform = [...allTables].filter((t) => !excludedTables.has(t));
    if (!tablesToTransform.length) return true;

    let r = sh('npx', ['@servicenow/sdk', 'transform', '--table', tablesToTransform.join(','), '--auth', alias, '--force'], { cwd: appDir });
    if (r.code === 0) return true;

    console.log(`[extract] transform failed (exit ${r.code}${r.signal ? `, signal ${r.signal}` : ''}) — re-running with debug output to identify the exact cause`);
    const rDebug = sh('npx', ['@servicenow/sdk', 'transform', '--table', tablesToTransform.join(','), '--auth', alias, '--force', '-d'], { cwd: appDir });

    const lines = rDebug.out.split('\n');
    const errIdx = lines.findIndex((l) => l.includes('ERROR: Transform failed'));
    if (errIdx === -1) {
      console.error('[extract] transform failed but no "ERROR: Transform failed" line was found in the debug output — stopping rather than guessing which record caused it.');
      return false;
    }
    let culprit = null;
    for (let i = errIdx; i >= 0; i--) {
      const m = lines[i].match(/Transforming record into shape: ([a-zA-Z0-9_]+)\.([a-f0-9]{32})/);
      if (m) { culprit = { table: m[1], sysId: m[2] }; break; }
    }
    if (!culprit || !tablesToTransform.includes(culprit.table)) {
      console.error('[extract] found a real transform error but could not attribute it to one of the currently-included tables — stopping rather than guessing.');
      return false;
    }

    excludedTables.add(culprit.table);
    quarantineLog.push({ table: culprit.table, sysId: culprit.sysId, reason: 'transform-error', attempt });
    console.log(`[extract] confirmed transform error on table "${culprit.table}" (record ${culprit.sysId}) — will exclude and restart from a clean init`);
    return 'retry-from-init';
  }
  return false;
}

// Parses `now-sdk build` TypeScript diagnostics for the generated file(s) that errored, and maps
// each back to its source table (generated files are named <table>_<sysid>.now.ts).
function parseBuildFailureTables(buildOut) {
  const tables = new Set();
  const re = /generated\/.*?\/([a-zA-Z0-9_]+)_[a-f0-9]{32}\.now\.ts:\d+:\d+ - error/g;
  let m;
  while ((m = re.exec(buildOut))) tables.add(m[1]);
  return [...tables];
}

// --- host / secret scan -----------------------------------------------------------------------
// Everything below encodes, as repeatable logic, what was done by hand via ad-hoc grep in a prior
// session on this same tool's first real run: find literal hostnames and credential-shaped fields
// baked into the exported records, then check whether removing that record would dangle a reference
// elsewhere in the same export. It does NOT decide anything or delete anything — it reports, and the
// pipeline refuses to push (not commit — push) until a human has seen the report or passes --allowPush.
//
// Known patterns, not a claim of completeness — same spirit as KNOWN_UNSUPPORTED_TABLE_PREFIXES above.
const HOST_PATTERNS = [/https?:\/\/[a-zA-Z0-9._-]+/g, /\b[a-zA-Z0-9-]+\.service-now\.com\b/g];
const SECRET_FIELD_NAMES = ['client_secret', 'password', 'password2', 'secret', 'private_key', 'access_token', 'refresh_token', 'api_key', 'token'];

function listAllRecordFiles() {
  const files = [];
  function walk(dir) {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(now\.ts|js|xml)$/.test(entry.name) && entry.name !== 'keys.ts') files.push(full);
    }
  }
  walk(path.join(appDir, 'src'));
  walk(path.join(appDir, 'metadata'));
  return files;
}

function tableAndSysIdFromFilename(file) {
  const base = path.basename(file).replace(/\.(now\.ts|server\.js|js|xml)$/, '');
  const m = base.match(/^(.+)_([a-f0-9]{32})$/);
  return m ? { table: m[1], sysId: m[2] } : { table: base, sysId: null };
}

function findDependents(sysId, selfFile) {
  const dependents = [];
  for (const file of listAllRecordFiles()) {
    if (file === selfFile) continue;
    const content = readFileSync(file, 'utf8');
    if (content.includes(sysId)) dependents.push(path.relative(appDir, file));
  }
  return dependents;
}

function scanForHostsAndSecrets() {
  const findings = [];
  for (const file of listAllRecordFiles()) {
    const content = readFileSync(file, 'utf8');
    const hostMatches = new Set();
    for (const pattern of HOST_PATTERNS) {
      for (const m of content.matchAll(pattern)) hostMatches.add(m[0]);
    }
    const secretFields = SECRET_FIELD_NAMES.filter((f) => new RegExp(`\\b${f}\\b\\s*[:=]`).test(content));
    if (!hostMatches.size && !secretFields.length) continue;

    const { table, sysId } = tableAndSysIdFromFilename(file);
    const dependents = sysId ? findDependents(sysId, file) : [];
    findings.push({
      file: path.relative(appDir, file),
      table,
      sysId,
      hosts: [...hostMatches],
      secretFields,
      dependents,
      classification: dependents.length ? 'has-dependents' : 'no-dependents-found',
    });
  }
  return findings;
}

let buildSucceeded = false;
for (let cycle = 1; cycle <= maxCycles; cycle++) {
  console.log(`[extract] ===== cycle ${cycle}: clean init, exclusions so far: ${[...excludedTables].join(', ') || '(none)'} =====`);
  freshInit();

  const transformResult = runTransform();
  if (transformResult === false) {
    console.error('[extract] transform could not converge — stopping.');
    process.exit(1);
  }
  // transformResult === true (converged) or 'retry-from-init' (a new exclusion was added this cycle,
  // so metadata state is now a mix of converted/unconverted — cleanest to restart the cycle).
  if (transformResult === 'retry-from-init') continue;

  const buildRes = sh('npx', ['@servicenow/sdk', 'build'], { cwd: appDir });
  if (buildRes.code === 0) { buildSucceeded = true; break; }

  const badTables = parseBuildFailureTables(buildRes.out);
  if (!badTables.length) {
    console.error('[extract] build failed but no offending generated-file table could be identified from the diagnostics — stopping rather than guessing.');
    process.exit(1);
  }
  badTables.forEach((t) => {
    excludedTables.add(t);
    quarantineLog.push({ table: t, reason: 'build-error' });
    console.log(`[extract] confirmed build error sourced from table "${t}" — will exclude and restart from a clean init`);
  });
}

if (!buildSucceeded) {
  console.error(`[extract] did not reach a successful build within ${maxCycles} cycles — stopping.`);
  process.exit(1);
}

if (quarantineLog.length) {
  writeFileSync(path.join(appDir, 'quarantine-log.json'), JSON.stringify(quarantineLog, null, 2));
  console.log(`[extract] ${excludedTables.size} table(s) kept as raw XML (not converted to Fluent — their records still deploy on build/install as-is) — see quarantine-log.json:`);
  quarantineLog.forEach((q) => console.log(`  - ${q.table}${q.sysId ? ` (triggered by record ${q.sysId})` : ''} [${q.reason}]`));
}

// credential-file guard — cheap defensive check for a stray secrets file landing in the app dir
// (this tool's own .env lives outside appDir by design, but this catches it if that ever changes,
// or if the target app's own repo/export happens to carry one).
const SUSPICIOUS_FILENAMES = /^\.env(\..+)?$|^id_rsa$|^id_ed25519$|\.pem$|^credentials\.json$/i;
const suspiciousFiles = [];
(function scanForCredentialFiles(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) scanForCredentialFiles(full);
    else if (SUSPICIOUS_FILENAMES.test(entry.name)) suspiciousFiles.push(path.relative(appDir, full));
  }
})(appDir);
if (suspiciousFiles.length) {
  console.error(`[extract] found credential-shaped filename(s) in the app directory — stopping before commit: ${suspiciousFiles.join(', ')}`);
  process.exit(1);
}

const scanFindings = scanForHostsAndSecrets();
writeFileSync(path.join(appDir, 'host-secret-scan.json'), JSON.stringify(scanFindings, null, 2));
if (scanFindings.length) {
  console.log(`[extract] host/secret scan: ${scanFindings.length} file(s) flagged — see host-secret-scan.json:`);
  scanFindings.forEach((f) => {
    console.log(`  - ${f.file} [${f.classification}]${f.hosts.length ? ` hosts=${f.hosts.join(', ')}` : ''}${f.secretFields.length ? ` secretFields=${f.secretFields.join(', ')}` : ''}`);
    if (f.dependents.length) f.dependents.forEach((d) => console.log(`      depended on by: ${d}`));
  });
} else {
  console.log('[extract] host/secret scan: nothing flagged');
}

// git init/commit/push
if (!existsSync(path.join(appDir, '.git'))) {
  sh('git', ['init'], { cwd: appDir });
}
sh('git', ['add', '-A'], { cwd: appDir });
const commitMsg = `Extract ${packageName} via Now SDK Fluent transform${excludedTables.size ? ` (${excludedTables.size} table(s) kept as raw XML)` : ''}`;
let r = sh('git', ['commit', '-m', commitMsg], { cwd: appDir });
if (r.code !== 0 && !r.out.includes('nothing to commit')) { console.error('[extract] git commit failed'); process.exit(1); }

if (gitRemote) {
  if (scanFindings.length && !allowPush) {
    console.error(`[extract] committed locally but NOT pushed — host/secret scan found ${scanFindings.length} file(s) to review (host-secret-scan.json). Re-run with --allowPush once reviewed.`);
    process.exit(1);
  }
  const remoteCheck = sh('git', ['remote'], { cwd: appDir });
  if (!remoteCheck.out.includes('origin')) {
    sh('git', ['remote', 'add', 'origin', gitRemote], { cwd: appDir });
  }
  sh('git', ['branch', '-M', 'main'], { cwd: appDir });
  r = sh('git', ['push', '-u', 'origin', 'main'], { cwd: appDir });
  if (r.code !== 0) { console.error('[extract] git push failed'); process.exit(1); }
}

console.log('[extract] done');
