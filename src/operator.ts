import { control } from './control.js';
import { ask } from './prompt.js';

async function main() {
  if (!process.env.GATEWAY_CONTROL_SOCKET) throw new Error('The local control socket is not configured.');
  if (process.argv[2]==='refresh') {
    await control({action:'refresh'});
    return;
  }
  if (process.argv[2]==='drain') {
    await control({action:'drain'});
    console.log('Gateway drained. All active editors closed.');
    return;
  }
  const url=await ask('Paste the affected workspace URL: ');
  const {file,pages,snapshotId,recovery}=await control({action:'review',url});
  if(!recovery) { console.log('No pending recovery for this file.'); return; }
  console.log(JSON.stringify({file,pages,reason:recovery.reason,at:recovery.at},null,2));
  console.log('Check the saved file in Penpot. Compare the affected objects with the intended result.');
  console.log('Resuming discards old handles. It does not retry or verify the original script.');
  if(await ask('Type RESUME only after reviewing the saved design: ')!=='RESUME'){
    console.log('Editing stays paused.');return;
  }
  await control({action:'acknowledge',url,id:recovery.id,snapshotId});
  console.log('Editing resumed. Open the file again before editing.');
}
main().catch(error=>{console.error('Operation stopped. '+error.message);process.exitCode=1;});
