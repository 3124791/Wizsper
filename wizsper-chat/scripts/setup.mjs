#!/usr/bin/env node
// One-command setup for Wizsper Chat on Cloudflare Workers.
//
//   node scripts/setup.mjs              # configure .dev.vars, upload secret, deploy
//   node scripts/setup.mjs --local      # configure .dev.vars only (for `npm run dev`)
//   node scripts/setup.mjs --deploy     # explicitly deploy after configuring
//   node scripts/setup.mjs --integrated # target the root Wizsper Worker (+ /chat/)
//
// Flags:
//   --integrated           Configure/deploy the root Wizsper Worker + integrated chat
//   --standalone           Explicitly target the standalone wizsper-chat/ Worker (default)
//   --local, --no-deploy   Skip Cloudflare login/secret/deploy (local dev only)
//   --deploy               Deploy to Cloudflare (default unless --local is given)
//   --no-install           Skip `npm install` check
//   --no-login             Do not run `wrangler login` if not authenticated
//   --name <worker-name>   Set the Worker name in wrangler.toml
//   --username <name>      Set ADMIN_USERNAME in .dev.vars / wrangler.toml
//   --help                 Show this help
//
// Environment:
//   CLOUDFLARE_API_TOKEN   Use a token instead of interactive `wrangler login`
//   ADMIN_PASSWORD         Use this admin password instead of generating one (only for a new .dev.vars)
//   ADMIN_USERNAME         Default admin username if creating .dev.vars (default: admin)

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = resolve(ROOT, '..');
const WRANGLER_BIN = join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
let WORK_DIR = ROOT;
let DEV_VARS_PATH = join(ROOT, '.dev.vars');
let WRANGLER_TOML_PATH = join(ROOT, 'wrangler.toml');
let IS_INTEGRATED = false;

const c = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m', cyan: '\x1b[36m', magenta: '\x1b[35m',
};
const log = (...a) => console.log(...a);
const step = (msg) => log(`\n${c.cyan}${c.bold}▸ ${msg}${c.reset}`);
const ok = (msg) => log(`  ${c.green}✓${c.reset} ${msg}`);
const info = (msg) => log(`  ${c.dim}${msg}${c.reset}`);
const warn = (msg) => log(`  ${c.yellow}!${c.reset} ${msg}`);
const fail = (msg) => log(`  ${c.red}✗${c.reset} ${msg}`);

function usage() {
  log(`
${c.bold}Wizsper Chat — Cloudflare auto-setup${c.reset}

Usage:
  node scripts/setup.mjs [options]

Options:
  --integrated           Target the root Wizsper Worker (serves / + /chat/ + /chat/admin)
  --standalone           Target the standalone wizsper-chat Worker (default)
  --local, --no-deploy   Configure .dev.vars only; skip login, secret upload, deploy
  --deploy               Login, upload ADMIN_PASSWORD secret, and deploy (default)
  --no-install           Skip installing npm dependencies
  --no-login             Skip interactive \`wrangler login\` if not authenticated
  --name <name>          Worker name (default from wrangler.toml)
  --username <name>      Admin username (default: admin)
  -h, --help             Show this help

Environment:
  CLOUDFLARE_API_TOKEN   Deploy with an API token instead of interactive login
  ADMIN_PASSWORD         Use this password when creating a new .dev.vars
  ADMIN_USERNAME         Admin username when creating a new .dev.vars

Examples:
  npm run setup                 # full setup + deploy (first run creates credentials)
  npm run setup:local           # local development only (wrangler dev)
  npm run deploy                # deploy with existing .dev.vars credentials
  npm run setup -- --integrated # from the repo root: deploy Wizsper + integrated chat
`);
}

function parseArgs(argv) {
  const opts = {
    local: false,
    deployFlag: false,
    install: true,
    login: true,
    name: '',
    username: '',
    integrated: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--integrated') opts.integrated = true;
    else if (a === '--standalone') opts.integrated = false;
    else if (a === '--local' || a === '--no-deploy') opts.local = true;
    else if (a === '--deploy') opts.deployFlag = true;
    else if (a === '--no-install') opts.install = false;
    else if (a === '--no-login') opts.login = false;
    else if (a === '-h' || a === '--help') { usage(); process.exit(0); }
    else if (a === '--name' || a.startsWith('--name=')) {
      opts.name = a.includes('=') ? a.slice(a.indexOf('=') + 1) : argv[++i];
    } else if (a === '--username' || a.startsWith('--username=')) {
      opts.username = a.includes('=') ? a.slice(a.indexOf('=') + 1) : argv[++i];
    } else {
      fail(`Unknown option: ${a}`);
      usage();
      process.exit(2);
    }
  }
  return opts;
}

function parseDevVars(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx < 0) continue;
    const key = trimmed.slice(0, idx).trim();
    let value = trimmed.slice(idx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function generatePassword() {
  // 24 random bytes -> 32 URL-safe characters (~190 bits of entropy)
  return randomBytes(24).toString('base64url');
}

function readTomlWorkerName() {
  const fallback = IS_INTEGRATED ? 'wizsper' : 'wizsper-chat';
  try {
    const text = readFileSync(WRANGLER_TOML_PATH, 'utf8');
    const m = /^\s*name\s*=\s*"([^"]+)"/m.exec(text);
    return m ? m[1] : fallback;
  } catch {
    return fallback;
  }
}

function ensureLocalConfig(opts) {
  step('Local configuration (.dev.vars)');
  let existing = {};
  if (existsSync(DEV_VARS_PATH)) {
    existing = parseDevVars(readFileSync(DEV_VARS_PATH, 'utf8'));
    info('Found existing .dev.vars — keeping current credentials.');
  }
  if (!existing.ADMIN_USERNAME) existing.ADMIN_USERNAME = (opts.username || process.env.ADMIN_USERNAME || 'admin').trim() || 'admin';
  if (opts.username) existing.ADMIN_USERNAME = opts.username.trim();
  if (!existing.ADMIN_PASSWORD || existing.ADMIN_PASSWORD === 'replace-with-a-long-random-password') {
    if (process.env.ADMIN_PASSWORD) {
      existing.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
      ok('Using ADMIN_PASSWORD from environment.');
    } else {
      existing.ADMIN_PASSWORD = generatePassword();
      ok('Generated a strong random admin password.');
    }
  } else if (existsSync(DEV_VARS_PATH)) {
    ok('Reusing existing admin password from .dev.vars.');
  } else {
    ok('Using ADMIN_PASSWORD from environment.');
  }
  const content = [
    '# Wizsper Chat local secrets - DO NOT COMMIT (already in .gitignore)',
    '# Used by `npm run dev` and uploaded to Cloudflare as the ADMIN_PASSWORD secret by setup.',
    `ADMIN_USERNAME=${existing.ADMIN_USERNAME}`,
    `ADMIN_PASSWORD=${existing.ADMIN_PASSWORD}`,
    '',
  ].join('\n');
  writeFileSync(DEV_VARS_PATH, content, 'utf8');
  ok(`.dev.vars written (admin username: ${existing.ADMIN_USERNAME}).`);

  // Keep wrangler.toml's ADMIN_USERNAME var in sync so production uses the same username.
  try {
    let toml = readFileSync(WRANGLER_TOML_PATH, 'utf8');
    const updated = toml.replace(/^(\s*ADMIN_USERNAME\s*=\s*)"[^"]*"/m, `$1"${existing.ADMIN_USERNAME.replace(/"/g, '\\"')}"`);
    if (updated !== toml) {
      writeFileSync(WRANGLER_TOML_PATH, updated, 'utf8');
      info(`wrangler.toml ADMIN_USERNAME set to "${existing.ADMIN_USERNAME}".`);
    }
  } catch (err) {
    warn('Could not update ADMIN_USERNAME in wrangler.toml: ' + err.message);
  }
  return existing;
}

function applyWorkerName(opts) {
  if (!opts.name) return readTomlWorkerName();
  const name = String(opts.name).trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) {
    fail('Worker name must be lowercase letters, numbers, and dashes (max 63 chars).');
    process.exit(2);
  }
  let toml = readFileSync(WRANGLER_TOML_PATH, 'utf8');
  toml = toml.replace(/^(\s*name\s*=\s*)"[^"]*"/m, `$1"${name}"`);
  writeFileSync(WRANGLER_TOML_PATH, toml, 'utf8');
  ok(`Worker name set to "${name}" in wrangler.toml.`);
  return name;
}

function runNode(script, args, { input, stdio = 'pipe', env = process.env } = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: WORK_DIR,
    input,
    encoding: 'utf8',
    stdio,
    env: { ...env, WRANGLER_HIDE_BANNER: 'true', NO_COLOR: '1' },
  });
}

function run(command, args, opts = {}) {
  const isWin = process.platform === 'win32';
  const res = spawnSync(command, args, {
    cwd: ROOT,
    stdio: opts.stdio || 'pipe',
    encoding: 'utf8',
    input: opts.input,
    env: { ...process.env, npm_config_update_notifier: 'false' },
  });
  if (res.error && isWin) {
    // Fallback through the shell for .cmd shims on Windows.
    return spawnSync(command + '.cmd', args, {
      cwd: ROOT, stdio: opts.stdio || 'pipe', encoding: 'utf8', input: opts.input, shell: false,
    });
  }
  return res;
}

function ensureDependencies(opts) {
  step('Dependencies');
  if (existsSync(WRANGLER_BIN)) {
    ok('wrangler is already installed locally.');
    return true;
  }
  if (!opts.install) {
    warn('wrangler is not installed and --no-install was passed.');
    return false;
  }
  info('Installing npm dependencies (wrangler)…');
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  let res = run(npm, ['install', '--no-audit', '--no-fund'], { stdio: 'inherit' });
  if (res.error && process.platform === 'win32') {
    res = spawnSync('npm install --no-audit --no-fund', { cwd: ROOT, stdio: 'inherit', shell: true });
  }
  if (res.status !== 0 || !existsSync(WRANGLER_BIN)) {
    fail('npm install failed. Run `npm install` manually and retry.');
    return false;
  }
  ok('Dependencies installed.');
  return true;
}

function wrangler(args, opts = {}) {
  return runNode(WRANGLER_BIN, ['--config', 'wrangler.toml', ...args], opts);
}

function cleanOutput(text) {
  // Strip ANSI escape sequences from wrangler output
  // eslint-disable-next-line no-control-regex
  return String(text || '').replace(/\x1b\[[0-9;]*m/g, '');
}

function isAuthenticated() {
  const res = wrangler(['whoami']);
  return res.status === 0;
}

function deployToCloudflare(creds, opts) {
  step('Cloudflare authentication');
  const hasToken = !!process.env.CLOUDFLARE_API_TOKEN;
  if (hasToken) {
    info('Using CLOUDFLARE_API_TOKEN from environment.');
    const who = wrangler(['whoami']);
    if (who.status === 0) ok('Cloudflare API token is valid.');
    else {
      warn('CLOUDFLARE_API_TOKEN could not be verified with `wrangler whoami`; continuing anyway.');
    }
  } else if (isAuthenticated()) {
    ok('Already signed in to Cloudflare.');
  } else if (!opts.login) {
    fail('Not signed in to Cloudflare and --no-login was passed.');
    log(`\n  Run ${c.bold}npx wrangler login${c.reset} (or set CLOUDFLARE_API_TOKEN) and then ${c.bold}npm run deploy${c.reset}.`);
    return false;
  } else {
    warn('Not signed in to Cloudflare.');
    info('A browser window will open so you can authorize Wrangler. If it does not open, copy the URL it prints.');
    const login = wrangler(['login'], { stdio: 'inherit' });
    if (login.status !== 0 || !isAuthenticated()) {
      fail('Cloudflare login failed or was cancelled.');
      log(`\n  Run ${c.bold}npx wrangler login${c.reset} (or set CLOUDFLARE_API_TOKEN) and then ${c.bold}npm run deploy${c.reset}.`);
      return false;
    }
    ok('Signed in to Cloudflare.');
  }

  step('Uploading ADMIN_PASSWORD secret');
  const secretRes = wrangler(['secret', 'put', 'ADMIN_PASSWORD'], { input: creds.ADMIN_PASSWORD + '\n' });
  const secretOut = cleanOutput((secretRes.stdout || '') + (secretRes.stderr || ''));
  if (secretRes.status !== 0) {
    // Some wrangler versions require an existing deployed Worker before `secret put`.
    if (/not found|doesn'?t exist|does not exist|no worker|doesn'?t seem to be a worker|create a worker/i.test(secretOut)) {
      warn('Worker does not exist yet — the secret will be uploaded after the first deploy attempt.');
      return { needsSecretAfterDeploy: true };
    }
    fail('Could not upload ADMIN_PASSWORD secret.');
    if (secretOut.trim()) info(secretOut.trim().split('\n').slice(-6).join('\n  '));
    return false;
  }
  ok('ADMIN_PASSWORD secret uploaded.');
  return { needsSecretAfterDeploy: false };
}

function deploy(credsSortOf) {
  step('Deploying Worker to Cloudflare');
  const res = wrangler(['deploy'], { stdio: 'pipe' });
  const out = cleanOutput((res.stdout || '') + (res.stderr || ''));
  if (res.status !== 0) {
    fail('Deployment failed.');
    log(out.trim().split('\n').slice(-15).map((l) => '  ' + l).join('\n'));
    return { ok: false, url: '' };
  }
  const urls = [...out.matchAll(/https:\/\/[a-z0-9][a-z0-9.-]*\.workers\.dev/gi)].map((m) => m[0]);
  const url = urls[0] || '';
  ok('Worker deployed.');
  if (url) ok(`Live URL: ${c.bold}${url}${c.reset}`);
  return { ok: true, url };
}

function printSummary(creds, url, localOnly) {
  const user = creds.ADMIN_USERNAME;
  const pass = creds.ADMIN_PASSWORD;
  log('');
  log(`${c.magenta}${c.bold}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${c.reset}`);
  log(`${c.magenta}${c.bold}  ${IS_INTEGRATED ? 'Wizsper + Chat' : 'Wizsper Chat'} is ready!${c.reset}`);
  log(`${c.magenta}${c.bold}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${c.reset}`);
  if (localOnly || !url) {
    log(`  ${c.bold}Local dev${c.reset}`);
    if (IS_INTEGRATED) {
      log(`    Wizsper: http://localhost:8787`);
      log(`    Chat:    http://localhost:8787/chat/`);
      log(`    Admin:   http://localhost:8787/chat/admin`);
      log(`    Start:   ${c.bold}npm run dev${c.reset}  ${c.dim}(from the repo root)${c.reset}`);
    } else {
      log(`    Chat:    http://localhost:8787`);
      log(`    Admin:   http://localhost:8787/admin`);
      log(`    Start:   ${c.bold}npm run dev${c.reset}`);
    }
  } else if (IS_INTEGRATED) {
    log(`  ${c.bold}Wizsper:${c.reset}     ${url}/`);
    log(`  ${c.bold}Chat:${c.reset}        ${url}/chat/`);
    log(`  ${c.bold}Admin:${c.reset}       ${url}/chat/admin`);
  } else {
    log(`  ${c.bold}Chat:${c.reset}        ${url}/`);
    log(`  ${c.bold}Admin:${c.reset}       ${url}/admin`);
  }
  log(`  ${c.bold}Admin user:${c.reset}  ${user}`);
  log(`  ${c.bold}Admin pass:${c.reset}  ${pass}`);
  log('');
  log(`  ${c.dim}Credentials are saved in .dev.vars (gitignored).${c.reset}`);
  log(`  ${c.dim}Change the admin password later:  npx wrangler secret put ADMIN_PASSWORD${c.reset}`);
  log(`  ${c.dim}Local run after deploy:           npm run dev${c.reset}`);
  log(`  ${c.dim}Re-deploy / sync secrets:         npm run deploy${c.reset}`);
  log(`  ${c.dim}Verify a running instance:        ADMIN_PASSWORD=... npm run smoke${IS_INTEGRATED ? '  (targets /chat)' : ''}${c.reset}`);
  log('');
}

function checkNodeVersion() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 19)) {
    fail(`Node.js 22.19 or newer is required (found v${process.versions.node}). Install it from https://nodejs.org and try again.`);
    process.exit(1);
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  IS_INTEGRATED = !!opts.integrated;
  if (IS_INTEGRATED) {
    WORK_DIR = REPO_ROOT;
    WRANGLER_TOML_PATH = join(REPO_ROOT, 'wrangler.toml');
    DEV_VARS_PATH = join(REPO_ROOT, '.dev.vars');
  }
  log(`${c.bold}${IS_INTEGRATED ? 'Wizsper + Chat' : 'Wizsper Chat'} setup${c.reset} ${c.dim}• Cloudflare Workers + Durable Objects${c.reset}`);
  checkNodeVersion();

  if (!existsSync(WRANGLER_TOML_PATH)) {
    fail(IS_INTEGRATED
      ? 'Root wrangler.toml not found. Run this script from a checkout of the Wizsper repository.'
      : 'wrangler.toml not found. Run this script from the wizsper-chat folder.');
    process.exit(1);
  }

  step('Worker configuration');
  const workerName = applyWorkerName(opts);
  ok(`Worker name: ${workerName}${IS_INTEGRATED ? ' (integrated root Worker)' : ''}`);

  const creds = ensureLocalConfig(opts);
  const localOnly = opts.local;

  if (!ensureDependencies(opts)) {
    fail('Cannot run without wrangler. Run `npm install` and try again.');
    process.exit(1);
  }

  if (localOnly) {
    printSummary(creds, '', true);
    return;
  }

  const auth = deployToCloudflare(creds, opts);
  if (!auth) process.exit(1);

  const result = deploy(creds);
  if (!result.ok) process.exit(1);

  if (auth.needsSecretAfterDeploy) {
    step('Uploading ADMIN_PASSWORD secret (post-deploy)');
    const secretRes = wrangler(['secret', 'put', 'ADMIN_PASSWORD'], { input: creds.ADMIN_PASSWORD + '\n' });
    if (secretRes.status !== 0) {
      fail('Worker deployed, but the ADMIN_PASSWORD secret could not be uploaded.');
      const out = cleanOutput((secretRes.stdout || '') + (secretRes.stderr || ''));
      if (out.trim()) info(out.trim().split('\n').slice(-6).join('\n  '));
      log(`\n  Upload it manually:  echo <password> | npx wrangler secret put ADMIN_PASSWORD`);
      log(`  Then open the admin console and sign in with the credentials below.`);
      printSummary(creds, result.url, false);
      process.exit(1);
    }
    ok('ADMIN_PASSWORD secret uploaded.');
    // Redeploy is not needed for secret availability, but the first request after secret upload works.
  }

  printSummary(creds, result.url, false);
}

main();
