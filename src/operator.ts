import { control } from './control.js';
import { ask, message } from './prompt.js';

async function main() {
  if (!process.env.GATEWAY_CONTROL_SOCKET) throw new Error('The local control socket is not configured.');
  if (process.argv[2] === 'refresh') {
    await control({ action: 'refresh' });
    return;
  }
  if (process.argv[2] === 'drain') {
    await control({ action: 'drain' });
    console.log('Gateway drained. All active editors closed.');
    return;
  }
  const url = await ask(message('Paste the affected workspace URL: ', '貼上受影響的編輯器連結  '));
  const { file, pages, snapshotId, recovery } = await control({ action: 'review', url });
  if (!recovery) {
    console.log('No pending recovery for this file.');
    return;
  }
  console.log(JSON.stringify({ file, pages, reason: recovery.reason, at: recovery.at }, null, 2));
  console.log(
    message(
      'Check the saved file in Penpot. Compare the affected objects with the intended result.',
      '請在 Penpot 檢查已儲存的設計，核對受影響的物件。'
    )
  );
  console.log(
    message(
      'Resuming discards old handles. It does not retry or verify the original script.',
      '恢復編輯會清除原有的文件連線，不會重送腳本，也不能證明先前腳本的執行結果。'
    )
  );
  if (
    (await ask(
      message('Type RESUME only after reviewing the saved design: ', '確認已儲存的版本後，請輸入 RESUME  ')
    )) !== 'RESUME'
  ) {
    console.log(message('Editing stays paused.', '編輯維持暫停。'));
    return;
  }
  await control({ action: 'acknowledge', url, id: recovery.id, snapshotId });
  console.log(message('Editing resumed. Open the file again before editing.', '已恢復編輯，請重新開啟檔案。'));
}
main().catch(error => {
  console.error('Operation stopped. ' + error.message);
  process.exitCode = 1;
});
