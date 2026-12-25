import { ask, message } from './prompt.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { loadPolicy } from './access.js';
import { loadConfig } from './config.js';
import { control } from './control.js';

async function main() {
  const [command, name = 'default'] = process.argv.slice(2);
  const config = loadConfig();
  const policy = await loadPolicy(process.env.GATEWAY_ACCESS_FILE!, config.baseUrl);
  const selected = policy.clients.find(c => c.name === name);
  if (!selected) throw new Error('Unknown client');
  const http = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${Number(process.env.PORT || 3000)}/mcp`), {
    requestInit: {
      headers: {
        Authorization: 'Bearer ' + selected.token,
        ...(command === 'connect' ? {} : { 'X-Penpot-Setup-Probe': '1' }),
      },
      redirect: 'error',
    },
  });
  if (command === 'connect') {
    // SDK transports bridge stdio to the one shared scheduler. Never spawn a second gateway.
    const stdio = new StdioServerTransport();
    stdio.onmessage = message => {
      void http.send(message).catch(() => {
        if ('id' in message && 'method' in message)
          void stdio.send({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32000, message: 'Connection failed. Check ./setup status. Do not retry uncertain writes.' },
          });
      });
    };
    http.onmessage = message => {
      void stdio.send(message);
    };
    process.stdin.once('end', () => {
      void http.close();
      void stdio.close();
    });
    await http.start();
    await stdio.start();
    return;
  }
  const client = new Client({ name: 'penpot-setup-check', version: '1' });
  try {
    await client.connect(http);
    const { tools } = await client.listTools();
    if (tools.some(t => t.name === 'execute_code') !== (selected.role === 'edit')) throw new Error('Access mismatch');
    const call = async (tool: string, args: Record<string, unknown>) => {
      const result = CallToolResultSchema.parse(await client.callTool({ name: tool, arguments: args }));
      const part = result.content[0];
      if (part.type !== 'text') throw new Error('Unexpected result');
      const data = JSON.parse(part.text);
      if (result.isError) {
        console.error(data.message);
        process.exitCode = 1;
        return;
      }
      return data;
    };
    async function choose(label: string, args: Record<string, unknown>) {
      let offset = 0;
      for (;;) {
        const result = await call('list_documents', { ...args, offset, limit: 20 });
        if (!result) return;
        if (!result.items.length) {
          console.log(
            message(
              'No accessible ' +
                label +
                ' found. Open ' +
                config.baseUrl +
                ' to create one or ask for a team invitation.',
              '目前沒有可選的項目。請到 ' + config.baseUrl + ' 建立團隊、專案或檔案，也可請團隊成員邀請你。'
            )
          );
          return;
        }
        for (const [i, item] of result.items.entries())
          console.log(i + 1 + '. ' + JSON.stringify(item.name) + ' • ' + item.id);
        const answer = await ask(
          message(
            'Choose a ' +
              label +
              ' by number' +
              (result.nextOffset !== null ? ' or N for next page' : '') +
              ' (Enter to exit): ',
            '請輸入' +
              (label === 'team' ? '團隊' : label === 'project' ? '專案' : '檔案') +
              '編號' +
              (result.nextOffset !== null ? '，輸入 N 換頁' : '') +
              '，按 Enter 結束  '
          )
        );
        if (!answer) return;
        if (answer.toLowerCase() === 'n' && result.nextOffset !== null) {
          offset = result.nextOffset;
          continue;
        }
        if (/^\d+$/.test(answer) && result.items[Number(answer) - 1]) return result.items[Number(answer) - 1];
      }
    }
    if (command === 'test' || command === 'browse') {
      let url = '';
      if (command === 'browse') {
        const team = await choose('team', {});
        if (!team) return;
        const project = await choose('project', { teamId: team.id });
        if (!project) return;
        const file = await choose('file', { teamId: team.id, projectId: project.id });
        if (!file) return;
        console.log('Selected • ' + JSON.stringify([team.name, project.name, file.name]));
        console.log('Workspace link • ' + file.url);
        url = file.url;
      } else for await (const chunk of process.stdin) url += chunk;
      const data = await call('read_document', { url: url.trim() });
      if (data) {
        console.log(
          JSON.stringify(
            { file: data.file.name, pages: data.pages.map((p: { name: string }) => p.name), canEdit: data.canEdit },
            null,
            2
          )
        );
        if (data.recovery)
          console.log(
            message(
              'Editing paused. Compare the saved design, then run ./setup recover.',
              '編輯已暫停。請先核對已儲存的版本，再執行 ./setup recover。'
            )
          );
      }
    } else {
      const data = await call('gateway_status', {});
      if (data) {
        console.log('MCP • ' + data.connection + ' • ' + name + ' • ' + data.access);
        console.log('Login • ' + data.login + '   Saved reads • ' + data.read + '   Official MCP • ' + data.upstream);
        console.log('Browsers • ' + data.browsers + '   Active or queued • ' + data.pending);
        if (data.writeMode && selected.role === 'edit')
          console.log(data.writeMode === 'browser'
            ? message('Batch edits • Browser mode for live collaboration', '批次編輯 • Browser 模式，可即時共編')
            : message('Batch edits • auto for agents on this gateway. Use browser for live collaboration.',
              '批次編輯 • auto 適用於本服務的 Agent。需要即時共編時請使用 Browser 模式。'));
        if (process.env.GATEWAY_CONTROL_SOCKET) {
          const { count } = await control({ action: 'pending' });
          if (count)
            console.log(
              message(
                'Files awaiting review • ' + count + '   Run ./setup recover',
                '有 ' + count + ' 份檔案暫停編輯，請執行 ./setup recover 核對版本。'
              )
            );
        }
        const activity = data.clientActivity;
        console.log(
          message('AI client • ', 'AI 工具 • ') +
            (activity?.lastRead
              ? message('last successful read ', '上次讀取成功 ') + activity.lastRead
              : activity?.lastRequest
                ? message('connected, waiting for first read', '已連線，等待第一次讀取')
                : message('waiting for connection', '等待 AI 工具連線'))
        );
        if (data.next && (data.upstream === 'ok' || selected.role === 'edit' || data.login !== 'ok'))
          console.log(data.next);
        if (selected.role === 'read' && data.upstream !== 'ok')
          console.log(message('Official MCP is optional for saved reads.', '只讀取已儲存內容時，無須啟動官方 MCP。'));
        if (data.login !== 'ok' || data.read !== 'ok') process.exitCode = 1;
      }
    }
  } finally {
    await client.close();
  }
}
main().catch(() => {
  console.error('Connection failed. Check ./setup clients, ./setup status and the local gateway.');
  process.exitCode = 1;
});
