// Public source comparison only. Do not infer editor or snapshot behavior from it.
import assert from 'node:assert/strict';
const refs = ['2.20.0', '2.20.1-RC2'];
async function source(ref, path) {
  const response = await fetch('https://raw.githubusercontent.com/penpot/penpot/' + ref + '/' + path, {
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  });
  assert.equal(response.status, 200, ref + ' ' + path);
  return response.text();
}
for (const file of [
  'server/src/PluginBridge.ts',
  'server/src/dispatch/TaskDispatcher.ts',
  'server/src/dispatch/SingleInstanceTaskDispatcher.ts',
  'server/src/tools/ExecuteCodeTool.ts',
  'plugin/src/task-handlers/ExecuteCodeTaskHandler.ts',
  'server/src/RollbackNotices.ts',
]) {
  const [released, candidate] = await Promise.all(refs.map(ref => source(ref, 'mcp/packages/' + file)));
  assert(
    released.length > 100 && released === candidate,
    'Review changes to ' + file + ' before enabling this release'
  );
  console.log('MATCH', file);
}
for (const ref of refs) {
  const file = await source(ref, 'backend/src/app/rpc/commands/files.clj');
  for (const cmd of ['get-file', 'get-file-tokens', 'get-file-stats', 'get-page'])
    assert(file.includes('(sv/defmethod ::' + cmd + '\n'), ref + ' missing ' + cmd);
  console.log('FOUND official read commands on', ref);
}
