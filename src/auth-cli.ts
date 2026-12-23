import { ask, hiddenPassword } from './prompt.js';
import { stdin, stdout } from 'node:process';
import { resolve } from 'node:path';
import { request } from 'playwright';
import { siteRoot } from './site.js';
import { passwordLogin, saveSession, enableMcp } from './auth.js';

function option(name: string) { const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1]; }

async function main() {
  if (!stdin.isTTY) throw new Error('Run this command in your own interactive terminal. Do not pipe credentials.');
  const baseUrl = option('--base-url') || process.env.PENPOT_BASE_URL;
  if (!baseUrl) throw new Error('Usage: npm run auth -- --base-url https://your-penpot.example');
  const site = siteRoot(baseUrl);
  const path = resolve(option('--output') || '.state/session.json');
  const email = await ask(`Penpot: ${site}\nEmail: `);
  let password = await hiddenPassword();
  const context = await request.newContext();
  try {
    await passwordLogin(context, site, email, password);
    password = '';
    if (process.argv.includes('--enable-mcp')) await enableMcp(context, site);
    await saveSession(context, path);
    stdout.write(`Login succeeded. Session saved with mode 0600: ${path}\nPassword was not saved. Do not commit or share the session file.\n`);
  } finally { password = ''; await context.dispose(); }
}
main().catch(() => { console.error('Login did not complete. Check the site URL, network, credentials and password-login policy. No password was saved.'); process.exitCode = 1; });
