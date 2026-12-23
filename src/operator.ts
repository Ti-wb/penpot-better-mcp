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
  let url = await ask(
    message(
      'Paste the affected workspace URL or press Enter to search accessible file lists: ',
      '貼上受影響的編輯器連結，或按 Enter 從可讀取的檔案清單搜尋  '
    )
  );
  if (!url) {
    const { count, files } = await control({ action: 'locate' });
    if (!count) return console.log(message('No files need review.', '目前沒有需要核對的檔案。'));
    if (count > files.length)
      console.log(
        message(
          'Some files are missing from this dashboard. Check access and try their original workspace links.',
          '部分檔案未出現在清單。請確認帳號權限，再試原始編輯器連結。'
        )
      );
    if (!files.length) return;
    for (const [i, file] of files.entries()) console.log(i + 1 + '. ' + JSON.stringify(file.path) + '  ' + file.url);
    const choice = await ask(
      message('Choose a number to review (Enter to exit): ', '輸入要核對的編號，按 Enter 離開  ')
    );
    if (!/^\d+$/.test(choice) || !files[Number(choice) - 1]) return;
    url = files[Number(choice) - 1].url;
  }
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
