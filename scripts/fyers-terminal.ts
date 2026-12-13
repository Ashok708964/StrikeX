import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

const ENV_PATH = path.resolve(process.cwd(), '.env');
const FYERS_API_BASE = 'https://api-t1.fyers.in/api/v3';

const FYERS_KEYS = [
  'FYERS_APP_ID',
  'FYERS_SECRET_ID',
  'FYERS_CLIENT_ID',
  'FYERS_ACCESS_TOKEN',
  'FYERS_REDIRECT_URI',
  'APP_URL',
  'BROKER_VAULT_KEY',
] as const;

type FyersEnvKey = (typeof FYERS_KEYS)[number];

function maskValue(val: string | undefined): string {
  if (!val || !val.trim()) return '(not set)';
  const v = val.trim();
  if (v.length <= 6) return '***';
  return `${v.slice(0, 4)}••••${v.slice(-3)} (${v.length} chars)`;
}

function readEnvMap(): Map<string, string> {
  const map = new Map<string, string>();
  if (!fs.existsSync(ENV_PATH)) return map;
  const content = fs.readFileSync(ENV_PATH, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    map.set(key, val);
  }
  return map;
}

function upsertEnvVars(updates: Partial<Record<FyersEnvKey, string>>): void {
  const existingLines = fs.existsSync(ENV_PATH)
    ? fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/)
    : [];
  const remaining = new Map<string, string>();
  for (const [k, v] of Object.entries(updates)) {
    if (typeof v === 'string') {
      remaining.set(k, v);
      process.env[k] = v;
    }
  }

  const nextLines = existingLines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) return line;
    const key = trimmed.slice(0, eqIdx).trim();
    if (remaining.has(key)) {
      const val = remaining.get(key)!;
      remaining.delete(key);
      return `${key}="${val.replace(/"/g, '\\"')}"`;
    }
    return line;
  });

  if (remaining.size > 0) {
    if (nextLines.length > 0 && nextLines[nextLines.length - 1].trim() !== '') {
      nextLines.push('');
    }
    nextLines.push('# StrikeX Fyers Backend Variables');
    for (const [k, v] of remaining.entries()) {
      nextLines.push(`${k}="${v.replace(/"/g, '\\"')}"`);
    }
  }

  fs.writeFileSync(ENV_PATH, `${nextLines.join('\n').replace(/\n+$/, '')}\n`, { mode: 0o600 });
}

function getEffectiveValue(key: FyersEnvKey): string {
  const fromFile = readEnvMap().get(key);
  return (fromFile ?? process.env[key] ?? '').trim();
}

function getEffectiveRedirectUri(): string {
  const explicit = getEffectiveValue('FYERS_REDIRECT_URI');
  if (explicit) return explicit;
  const appUrl = (getEffectiveValue('APP_URL') || 'http://localhost:3000').replace(/\/+$/, '');
  return `${appUrl}/auth/callback`;
}

function printStatus(): void {
  console.log('\n=== StrikeX Fyers Backend Environment Status ===');
  console.log(`Env file: ${ENV_PATH} (${fs.existsSync(ENV_PATH) ? 'present' : 'not created yet'})`);
  for (const key of FYERS_KEYS) {
    const val = getEffectiveValue(key);
    console.log(`  ${key.padEnd(20)} : ${maskValue(val)}`);
  }
  console.log(`  Effective Redirect   : ${getEffectiveRedirectUri()}`);
  console.log('');
}

function printAuthUrl(): void {
  const appId = getEffectiveValue('FYERS_APP_ID');
  if (!appId) {
    console.log('\n[!] FYERS_APP_ID is not set. Run Option 1 to load your Fyers variables first.\n');
    return;
  }
  const redirectUri = getEffectiveRedirectUri();
  const state = crypto.randomBytes(12).toString('hex');
  const params = new URLSearchParams({
    client_id: appId,
    redirect_uri: redirectUri,
    response_type: 'code',
    state,
  });
  console.log('\n=== Fyers API v3 OAuth Login URL ===');
  console.log(`Redirect URI (register in myapi.fyers.in): ${redirectUri}`);
  console.log(`Authorize URL:\n${FYERS_API_BASE}/generate-authcode?${params.toString()}\n`);
}

async function exchangeAuthCode(authCode: string): Promise<void> {
  const appId = getEffectiveValue('FYERS_APP_ID');
  const secretId = getEffectiveValue('FYERS_SECRET_ID');
  if (!appId || !secretId) {
    console.log('\n[!] Set FYERS_APP_ID and FYERS_SECRET_ID first.\n');
    return;
  }
  const appIdHash = crypto
    .createHash('sha256')
    .update(`${appId}:${secretId}`, 'utf8')
    .digest('hex');

  console.log('\nExchanging auth_code with Fyers API v3...');
  const resp = await fetch(`${FYERS_API_BASE}/validate-authcode`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      appIdHash,
      code: authCode.trim(),
    }),
  });
  const data = (await resp.json().catch(() => ({}))) as {
    s?: string;
    access_token?: string;
    message?: string;
  };
  if (!resp.ok || data.s !== 'ok' || !data.access_token) {
    console.log(`[ERROR] Fyers rejected auth_code: ${data.message || `HTTP ${resp.status}`}\n`);
    return;
  }
  upsertEnvVars({ FYERS_ACCESS_TOKEN: data.access_token });
  console.log('[OK] Saved fresh FYERS_ACCESS_TOKEN to .env (valid until 06:00 IST).');
  console.log('Restart the StrikeX backend server to pick up the new token.\n');
}

async function testFyersConnection(): Promise<void> {
  const appId = getEffectiveValue('FYERS_APP_ID');
  const accessToken = getEffectiveValue('FYERS_ACCESS_TOKEN');
  if (!appId || !accessToken) {
    console.log('\n[!] Both FYERS_APP_ID and FYERS_ACCESS_TOKEN are required to test live API connectivity.\n');
    return;
  }
  const authHeader = `${appId}:${accessToken}`;
  console.log('\nTesting Fyers API v3 /profile and /funds...');
  const [profResp, fundsResp] = await Promise.all([
    fetch(`${FYERS_API_BASE}/profile`, { headers: { Authorization: authHeader } }),
    fetch(`${FYERS_API_BASE}/funds`, { headers: { Authorization: authHeader } }),
  ]);

  const prof = (await profResp.json().catch(() => ({}))) as {
    s?: string;
    message?: string;
    data?: { fy_id?: string; name?: string; email_id?: string };
  };
  const funds = (await fundsResp.json().catch(() => ({}))) as {
    s?: string;
    message?: string;
    fund_limit?: Array<{ title?: string; equityAmount?: number }>;
  };

  if (!profResp.ok || prof.s !== 'ok') {
    console.log(`[FAIL] /profile error: ${prof.message || `HTTP ${profResp.status}`}\n`);
    return;
  }
  console.log(`[OK] Connected to Fyers Live API v3`);
  console.log(`     Client ID   : ${prof.data?.fy_id || '—'}`);
  console.log(`     Client Name : ${prof.data?.name || '—'}`);
  if (funds.s === 'ok' && Array.isArray(funds.fund_limit)) {
    const avail = funds.fund_limit.find((f) => /available/i.test(f.title || ''));
    const total = funds.fund_limit.find((f) => /total balance/i.test(f.title || ''));
    if (avail) console.log(`     Available   : ₹${Number(avail.equityAmount ?? 0).toFixed(2)}`);
    if (total) console.log(`     Total Limit : ₹${Number(total.equityAmount ?? 0).toFixed(2)}`);
  }
  console.log('');
}

async function runCliArgs(args: string[]): Promise<boolean> {
  if (args.length === 0) return false;

  if (args.includes('--status')) {
    printStatus();
    return true;
  }
  if (args.includes('--auth-url')) {
    printAuthUrl();
    return true;
  }
  if (args.includes('--test')) {
    await testFyersConnection();
    return true;
  }
  const exchIdx = args.indexOf('--exchange-code');
  if (exchIdx !== -1 && args[exchIdx + 1]) {
    await exchangeAuthCode(args[exchIdx + 1]);
    return true;
  }

  const updates: Partial<Record<FyersEnvKey, string>> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--set' && args[i + 1]) {
      const pair = args[++i];
      const eq = pair.indexOf('=');
      if (eq > 0) {
        const k = pair.slice(0, eq).trim() as FyersEnvKey;
        const v = pair.slice(eq + 1).trim();
        if (FYERS_KEYS.includes(k)) {
          updates[k] = v;
        } else {
          console.log(`[WARN] Ignored unknown key "${k}". Allowed: ${FYERS_KEYS.join(', ')}`);
        }
      }
    }
  }
  if (Object.keys(updates).length > 0) {
    if (!getEffectiveValue('BROKER_VAULT_KEY') && !updates.BROKER_VAULT_KEY) {
      updates.BROKER_VAULT_KEY = crypto.randomBytes(32).toString('hex');
    }
    upsertEnvVars(updates);
    console.log(`[OK] Updated ${Object.keys(updates).join(', ')} in .env.`);
    printStatus();
    return true;
  }

  console.log(`Usage:
  npm run fyers:env                              # Interactive Fyers backend variable loader
  npm run fyers:env -- --status                  # View current masked Fyers env status
  npm run fyers:env -- --set FYERS_APP_ID=... --set FYERS_SECRET_ID=...
  npm run fyers:env -- --auth-url                # Print Fyers OAuth login URL & callback
  npm run fyers:env -- --exchange-code <CODE>    # Exchange auth_code for daily token & save
  npm run fyers:env -- --test                    # Verify live Fyers /profile & /funds
`);
  return true;
}

async function runInteractive(): Promise<void> {
  const rl = readline.createInterface({ input, output });
  console.log('\n====================================================');
  console.log('   StrikeX — Fyers API v3 Backend Variable Loader   ');
  console.log('====================================================');
  printStatus();

  try {
    while (true) {
      console.log('Select an option:');
      console.log('  1) Load / Update Fyers variables in .env');
      console.log('  2) Generate Fyers OAuth login URL');
      console.log('  3) Exchange Fyers auth_code for daily FYERS_ACCESS_TOKEN');
      console.log('  4) Test live Fyers API v3 connection (/profile & /funds)');
      console.log('  5) Show current loaded Fyers variables (masked)');
      console.log('  6) Generate new 32-byte BROKER_VAULT_KEY');
      console.log('  0) Exit\n');

      const choice = (await rl.question('Option [0-6]: ')).trim();
      if (choice === '0' || choice.toLowerCase() === 'q') break;

      if (choice === '1') {
        console.log('\nPress Enter to keep existing value for any field.\n');
        const updates: Partial<Record<FyersEnvKey, string>> = {};
        for (const key of [
          'FYERS_APP_ID',
          'FYERS_SECRET_ID',
          'FYERS_CLIENT_ID',
          'FYERS_ACCESS_TOKEN',
          'FYERS_REDIRECT_URI',
          'APP_URL',
        ] as FyersEnvKey[]) {
          const cur = getEffectiveValue(key);
          const ans = (await rl.question(`${key} [${maskValue(cur)}]: `)).trim();
          if (ans) updates[key] = ans;
        }
        if (!getEffectiveValue('BROKER_VAULT_KEY')) {
          updates.BROKER_VAULT_KEY = crypto.randomBytes(32).toString('hex');
          console.log('[INFO] Auto-generated 32-byte BROKER_VAULT_KEY.');
        }
        if (Object.keys(updates).length > 0) {
          upsertEnvVars(updates);
          console.log('\n[OK] Saved to .env (chmod 600). Restart server to apply changes.\n');
        } else {
          console.log('\nNo changes made.\n');
        }
      } else if (choice === '2') {
        printAuthUrl();
      } else if (choice === '3') {
        const code = (await rl.question('Paste Fyers auth_code: ')).trim();
        if (code) await exchangeAuthCode(code);
      } else if (choice === '4') {
        await testFyersConnection();
      } else if (choice === '5') {
        printStatus();
      } else if (choice === '6') {
        const key = crypto.randomBytes(32).toString('hex');
        upsertEnvVars({ BROKER_VAULT_KEY: key });
        console.log('\n[OK] Generated & saved new 32-byte BROKER_VAULT_KEY to .env.\n');
      } else {
        console.log('\nInvalid option. Enter 0-6.\n');
      }
    }
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const handled = await runCliArgs(process.argv.slice(2));
  if (!handled) {
    await runInteractive();
  }
}

void main();
