import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
export const message = (en: string, zh: string) => (process.env.PENPOT_SETUP_LANG === 'zh-TW' ? zh : en);

export async function hiddenPassword(): Promise<string> {
  stdout.write(message('Password (hidden): ', '密碼（輸入時不顯示）  '));
  return new Promise((resolvePassword, reject) => {
    let value = '';
    const finish = () => {
      stdin.off('data', receive);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write('\n');
    };
    const receive = (chunk: Buffer) => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\u0003') {
          finish();
          reject(new Error('Cancelled'));
          return;
        }
        if (char === '\r' || char === '\n') {
          finish();
          resolvePassword(value);
          return;
        }
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else if (char >= ' ') value += char;
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', receive);
  });
}

export async function ask(question: string) {
  if (!stdin.isTTY || !stdout.isTTY) throw new Error('Run setup in an interactive terminal.');
  const prompt = createInterface({ input: stdin, output: stdout });
  try {
    return (await prompt.question(question)).trim();
  } finally {
    prompt.close();
  }
}
