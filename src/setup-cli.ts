import { BackendReader } from './backend-reader.js';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, unlink } from 'node:fs/promises';
import { request } from 'playwright';
import { clientName, loadPolicy, type Policy } from './access.js';
import { passwordLogin, saveSession, profile, enableMcp, privateFile } from './auth.js';
import { siteRoot } from './site.js';
import { parseDocument } from './document.js';
import { ask, hiddenPassword, message } from './prompt.js';

const dir = '.state/';
const session = dir + 'session.json',
  access = dir + 'clients.json';
const secret = () => randomBytes(32).toString('hex');
const [action, input = 'default'] = process.argv.slice(2);
let hint = 'Check the site URL and .state ownership. Run ./setup in your terminal.';
function stop(message: string): never {
  hint = message;
  throw new Error('Setup failed');
}
const clean = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');

async function initializeSite() {
  // Read a pasted link on stdin, never in a process argument or Docker environment.
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  hint = message('Paste an HTTPS Penpot site or editor link.', '請貼上使用 HTTPS 的 Penpot 站點或編輯器連結。');
  const link = input.trim();
  const url = new URL(link.includes('://') ? link : 'https://' + link);
  const site = siteRoot(url.origin + url.pathname);
  if (url.username || url.password) stop('Remove embedded credentials from the site URL.');
  if (url.hash || url.search) {
    hint = message(
      'Expected a site or workspace link. Copy the link from the editor, not the viewer.',
      '請從編輯器複製工作區連結，檢視及分享連結無法使用。'
    );
    const target = parseDocument(url.href, site);
    await privateFile(dir + 'first-read', target.url);
  }
  console.log(site);
}

async function login(site: string, policy?: Policy, destination = session) {
  const useExisting = existsSync(session) && action !== 'login' && action !== 'switch-account';
  if (useExisting) {
    const api = await request.newContext({ storageState: session });
    try {
      const identity = await profile(api, site);
      if (policy && policy.profileId !== identity.id)
        stop('This account does not match the installation. Use a separate directory for a different account.');
      return identity;
    } finally {
      await api.dispose();
    }
  }
  console.log(
    message(
      'No account yet? Register on this Penpot site or accept your team invitation first.',
      '還沒有帳號嗎？請先在該站註冊或接受團隊邀請。'
    )
  );
  console.log(
    message(
      'Password login only. Sites requiring SSO/MFA need an administrator-provisioned session.',
      '支援密碼登入。若站點要求單一登入或多因素驗證，請洽站點管理者。'
    )
  );
  const email = await ask(message('Penpot email: ', 'Penpot 電子郵件  '));
  let password = await hiddenPassword();
  const api = await request.newContext();
  try {
    await passwordLogin(api, site, email, password);
    password = '';
    const identity = await profile(api, site);
    if (policy && policy.profileId !== identity.id)
      stop('Account changed. Original login kept. Install separately for this account.');
    await saveSession(api, destination);
    return identity;
  } finally {
    password = '';
    await api.dispose();
  }
}

async function setup() {
  if (action === 'site') return initializeSite();
  const site = siteRoot(process.env.PENPOT_BASE_URL!);
  const name = clientName.parse(input);
  const configPath = dir + 'connections/' + name + '.json';
  hint = 'Check the private .state/clients.json file (0600) and the configured site.';
  let policy = existsSync(access) ? await loadPolicy(access, site) : undefined;
  const save = () => privateFile(access, JSON.stringify(policy) + '\n');
  const fingerprint = async (path: string) =>
    createHash('sha256')
      .update(await readFile(path))
      .digest('hex');
  if ((action === 'login' && policy) || action === 'switch-account') {
    if (!policy) stop('Run ./setup first.');
    const change = action === 'switch-account';
    console.log(message('Penpot site • ', 'Penpot 站點 • ') + site);
    if (change) {
      if (name === 'default' || policy.clients.some(c => c.name === name))
        stop('Choose a new, unused client name for this account.');
      console.log(
        message(
          'Switching accounts will close all editors and revoke every existing client. The new client will start read-only.',
          '切換帳號會關閉所有編輯器並撤銷既有連線。新連線預設唯讀。'
        )
      );
      if ((await ask(message('Type SWITCH to continue: ', '若要切換帳號，請輸入 SWITCH  '))) !== 'SWITCH')
        stop(message('No changes made.', '已取消，設定維持不變。'));
    }
    hint = 'Sign-in failed. The existing account was kept. Check the site and password.';
    const candidate = dir + 'next-session';
    const identity = await login(site, change ? undefined : policy, candidate);
    if (change) {
      if (identity.id === policy.profileId) stop('This is the same account. Use ./setup login.');
      console.log('New account • ' + clean(identity.email) + ' • Read-only client • ' + name);
      if ((await ask(message('Type APPLY to activate this account: ', '確認使用新帳號時，請輸入 APPLY  '))) !== 'APPLY')
        stop(message('No changes made.', '已取消，設定維持不變。'));
      policy = { site, profileId: identity.id, clients: [{ name, role: 'read', token: secret() }] };
    }
    policy.sessionHash = await fingerprint(candidate);
    await privateFile(dir + 'next-clients', JSON.stringify(policy) + '\n');
    console.log('Verified sign-in • ' + clean(identity.email));
    return;
  }
  if (action === 'init' || action === 'login' || action === 'adopt') {
    console.log(message('Penpot site • ', 'Penpot 站點 • ') + site);
    const legacy = !policy && existsSync(dir + 'gateway-token');
    if (legacy && action !== 'adopt')
      stop('Existing manual installation detected. Run ./setup adopt to keep its current editing credential.');
    if (
      legacy &&
      (await ask(
        message(
          'Existing clients will retain full editing access. Type KEEP to continue: ',
          '既有連線將保留完整的編輯權限。若要繼續，請輸入 KEEP  '
        )
      )) !== 'KEEP'
    )
      stop(message('No changes made.', '已取消，設定維持不變。'));
    hint = message(
      'Cannot verify this Penpot login. Check the site, password and network, then run ./setup login.',
      '無法登入，請確認站點、密碼和網路，再執行 ./setup login。'
    );
    const identity = await login(site, policy);
    if (!policy) {
      const token = legacy ? (await readFile(dir + 'gateway-token', 'utf8')).trim() : secret();
      if (token.length < 32 || !/^[a-zA-Z0-9._~-]{32,256}$/.test(token))
        stop('Unsupported existing credential. Keep the manual setup.');
      policy = {
        site,
        profileId: identity.id,
        sessionHash: await fingerprint(session),
        clients: [{ name: 'default', role: legacy ? 'edit' : 'read', token }],
      };
      await save();
    }
    console.log(message('Signed in • ', '已登入 • ') + clean(identity.email));
    return;
  }
  if (!policy) stop('Run ./setup first.');
  const selected = policy.clients.find(c => c.name === name);
  if (action === 'resolve') {
    const first = selected ?? policy.clients[0];
    if (!first) stop('No clients. Run ./setup add default');
    console.log(first.name);
    return;
  }
  if (action === 'clients') {
    for (const client of policy.clients) console.log(client.name + ' • ' + client.role);
    if (!policy.clients.length) console.log('No clients. Run ./setup add default');
    return;
  }
  if (action === 'add') {
    if (selected) stop('This name is in use. Choose another name or revoke it first.');
    if (policy.clients.length >= 128) stop('Revoke unused clients first.');
    policy.clients.push({ name, role: 'read', token: secret() });
    await save();
    console.log('Read-only client added • ' + name);
    return;
  }
  if (!selected) stop('Unknown client. Run ./setup clients');
  if (action === 'export') {
    const endpoint = process.env.GATEWAY_HTTP_URL || 'http://127.0.0.1:4545/mcp';
    const url = new URL(endpoint);
    if (
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.protocol !== 'http:' ||
      url.pathname !== '/mcp' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      stop('Use a loopback HTTP endpoint with /mcp for this export.');
    await privateFile(
      configPath,
      JSON.stringify(
        { mcpServers: { penpot: { url: url.href, headers: { Authorization: 'Bearer ' + selected.token } } } },
        null,
        2
      ) + '\n'
    );
    console.log('Private HTTP client settings written to ' + configPath + '. Keep this file secret.');
    return;
  }
  if (action === 'enable-edit') {
    if (selected.role === 'edit') {
      console.log('Editing already enabled.');
      return;
    }
    const enableHint = message(
      'Unable to enable the official integration. Check Penpot permissions or run ./setup login.',
      '無法啟用官方整合，請檢查 Penpot 權限或執行 ./setup login。'
    );
    hint = enableHint;
    const api = await request.newContext({ storageState: session });
    try {
      const identity = await profile(api, site);
      if (policy.profileId !== identity.id) stop('Login changed. Sign in with the original account.');
      console.log(`Site • ${site}\nAccount • ${clean(identity.email)}\nClient • ${name}`);
      const link = await ask(
        message(
          'Optional workspace URL to check the file and pages (Enter to skip): ',
          '可貼上編輯器連結核對檔案與頁面，或按 Enter 略過  '
        )
      );
      if (link) {
        hint = message(
          'Cannot read this workspace. Check the editor link. Editing was not enabled.',
          '無法讀取此設計，請核對編輯器連結。尚未啟用編輯。'
        );
        const target = parseDocument(link, site);
        const reader = new BackendReader({ baseUrl: site, storageState: session, timeoutMs: 30000 });
        const result = await reader.read(target);
        const part = result.content[0];
        if (part.type !== 'text') stop(hint);
        const { file, pages, canEdit } = JSON.parse(part.text);
        console.log(
          JSON.stringify(
            {
              file: file.name,
              pages: pages
                .filter((p: { id: string }) => !target.pageId || p.id === target.pageId)
                .map((p: { name: string }) => p.name),
              canEdit,
            },
            null,
            2
          )
        );
        if (canEdit === false)
          stop(message('This file is read-only for this Penpot account.', '此帳號在 Penpot 中只能讀取這份檔案。'));
      }
      hint = enableHint;
      console.log(
        message(
          'This enables Penpot MCP. Trusted scripts can modify or DELETE files, projects and teams across this account.',
          '啟用後，AI 工具可透過 Penpot MCP 修改或刪除此帳號能管理的所有檔案、專案及團隊，權限不限於預覽的檔案。'
        )
      );
      console.log(
        message(
          'Batch edits can write directly to Penpot. Use Browser mode if anyone else edits the same file.',
          '批次修改可以直接寫入 Penpot。同一份文件若還有人或其他服務在編輯，請使用 Browser 模式。'
        )
      );
      if ((await ask(message('Type EDIT to allow this client: ', '確定授權此工具時，請輸入 EDIT  '))) !== 'EDIT')
        stop(message('Editing was not enabled.', '尚未啟用編輯。'));
      await enableMcp(api, site);
    } finally {
      await api.dispose();
    }
    selected.role = 'edit';
  } else if (action === 'read-only') selected.role = 'read';
  else if (action === 'revoke') policy.clients = policy.clients.filter(c => c !== selected);
  else stop('Unknown setup command.');
  await save();
  if (!policy.clients.some(c => c.role === 'edit') && existsSync(dir + 'edit-enabled'))
    await unlink(dir + 'edit-enabled');
  if (action === 'revoke' && existsSync(configPath)) await unlink(configPath);
  console.log(
    'Updated • ' + name + ' • ' + (action === 'revoke' ? 'revoked' : selected.role) + '. Refresh the client tool list.'
  );
}

setup().catch(() => {
  console.error(hint);
  process.exitCode = 1;
});
