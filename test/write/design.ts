// A correct field value alone cannot establish layout or component equivalence.
// Compare identical small designs before editing, on disk, and after cold reopening.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { HeadlessAdapter } from '../../src/headless-adapter.js';
import { writeReport } from '../support.js';
import { isolatedTeam, Plugin, type Snapshot } from './fixture.js';
import { modify, WriteTrial, type Plan } from './queue.js';
import { addBoxes, blue, checkBoxes, fill, paintBoxes, pluginAdd, pluginPaint, red } from './rectangles.js';

await mkdir('test-results', { recursive: true });
const team = await isolatedTeam();
const writer = new WriteTrial();
const override = '#2b9254';
const label = 'Updated Typography';
const boxes = 100;
type Route = 'plugin' | 'browserless' | 'hybrid';
interface Parts { board: string; title: string; main: string; copy: string; custom: string }
type TextTree = { children: [{ children: [{ fontSize: string; children: [{ text: string; fontSize: string }] }] }] };

const seed = `
  const rect=(x,y)=>{
    const s=penpot.createRectangle();s.x=x;s.y=y;s.resize(64,36);
    s.fills=${JSON.stringify(fill(blue))};return s;
  };
  const board=penpot.createBoard();board.name="Row";board.resize(400,130);board.x=40;board.y=190;
  board.appendChild(rect(50,205));board.appendChild(rect(130,205));
  const flex=board.addFlexLayout();flex.dir="row";flex.columnGap=10;
  flex.horizontalPadding=12;flex.verticalPadding=12;
  const title=penpot.createText("Design");title.name="Title";title.x=10;title.y=80;title.fontSize="18";
  const component=penpot.library.local.createComponent([rect(80,400)]);
  const copy=component.instance();copy.x=220;copy.y=400;
  const custom=component.instance();custom.x=360;custom.y=400;
  return { board:board.id,title:title.id,main:component.mainInstance().children[0].id,
    copy:copy.children[0].id,custom:custom.children[0].id };
`;

function inspect({ objects }: Snapshot, ids: Parts) {
  const board = objects[ids.board], title = objects[ids.title];
  const children = board.shapes!.map(id => objects[id]).sort((a, b) => a.x - b.x);
  const leaf = (title.content as TextTree).children[0].children[0].children[0];
  const positions = title.positionData as { text: string; fontSize: string }[] | undefined;
  const color = (id: string) => objects[id].fills?.[0]?.fillColor;
  const round = (n: number) => Math.round(n * 100) / 100;
  return {
    flex: {
      gap: (board.layoutGap as { columnGap: number }).columnGap,
      actual: round(children[1].x - children[0].x - children[0].width),
    },
    text: {
      text: leaf.text, size: leaf.fontSize, width: round(title.width), height: round(title.height),
      positioned: positions?.map(p => p.text).join(''), positionSize: positions?.[0]?.fontSize,
    },
    component: {
      main: color(ids.main), copy: color(ids.copy), custom: color(ids.custom),
      linked: [ids.copy, ids.custom].every(id => objects[id].shapeRef === ids.main),
    },
  };
}

function directEdit(ids: Parts): Plan {
  return ({ objects }) => {
    const content = structuredClone(objects[ids.title].content) as TextTree;
    const paragraph = content.children[0].children[0];
    paragraph.fontSize = paragraph.children[0].fontSize = '26';
    paragraph.children[0].text = label;
    return {
      changes: [
        modify(ids.title, { content }),
        modify(ids.board, { 'layout-gap': { rowGap: 0, columnGap: 26 } }),
        modify(ids.main, { fills: fill(red) }),
      ],
      verify: saved => {
        assert.deepEqual(saved.objects[ids.title].content, content);
        const { flex, component } = inspect(saved, ids);
        assert.equal(flex.gap, 26);
        assert.equal(component.main, red);
      },
    };
  };
}

async function png(p: Plugin, shapeId: string, name: string) {
  const response = await p.adapter.exportShape(p.file.target, { shapeId, format: 'png' });
  const image = response.content.find(item => item.type === 'image');
  assert(image?.type === 'image', 'PNG export failed for ' + name);
  const bytes = Buffer.from(image.data, 'base64');
  assert.equal(bytes.readUInt32BE(0), 0x89504e47);
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  assert(width > 1 && height > 1, 'Degenerate export: ' + name);
  if (name.endsWith('-grid')) assert.deepEqual([width, height], [1592, 64]);
  await writeFile('test-results/write-' + name + '.png', bytes);
  return createHash('sha256').update(bytes).digest('hex');
}

async function design(route: Route) {
  const file = await team.createFile();
  const adapter = new HeadlessAdapter(team.config);
  const p = new Plugin(adapter, file);
  try {
    if (route !== 'plugin') {
      await writer.run(file, addBoxes(boxes));
      await writer.run(file, paintBoxes(boxes, 1));
      assert(!adapter.hasResources);
    } else {
      await p.open();
      assert.equal(await p.run(pluginAdd(boxes)), boxes);
      assert.equal(await p.run(pluginPaint(boxes, 1)), boxes);
      await adapter.close();
    }
    await p.open();
    checkBoxes(await file.read(), boxes, 1);
    assert.equal(await p.run(`
      const shapes=penpot.root.children;
      return shapes.length===${boxes} && shapes.every((s,i)=>s.name==='Round 1 Box '+i &&
        s.fills[0].fillColor==='${red}' && Math.abs(s.width-32)<.001 && Math.abs(s.height-16)<.001);
    `), true);
    // This Penpot version exports the root frame as 1x1. Group only after
    // confirming the original persisted structure and the live objects.
    const group = await p.run('return penpot.group(penpot.root.children).id;');
    const grid = await png(p, group, route + '-grid');
    // The complex starting design is built by the official plugin on both paths.
    const ids: Parts = await p.run(seed);
    const lookup = 'const ids=' + JSON.stringify(ids) + ';const get=k=>penpotUtils.findShapeById(ids[k]);';
    await p.run(lookup + `get("custom").fills=${JSON.stringify(fill(override))};return true;`);
    await adapter.close();
    const initial = inspect(await file.read(), ids);
    assert.deepEqual(initial.flex, { gap: 10, actual: 10 });
    assert.equal(initial.text.positioned, 'Design');
    assert.deepEqual(initial.component, { main: blue, copy: blue, custom: override, linked: true });
    if (route === 'browserless') {
      assert(!adapter.hasResources);
      await writer.run(file, directEdit(ids));
    } else {
      await p.open();
      await p.run(lookup + `
        get("board").flex.columnGap=26;
        get("title").characters=${JSON.stringify(label)};get("title").fontSize="26";
        get("main").fills=${JSON.stringify(fill(red))};return true;`);
      await adapter.close();
    }
    const saved = inspect(await file.read(), ids);
    console.log(route, 'saved', saved);
    await p.open();
    const live = await p.run(lookup + `
      const title=get("title"), row=get("board");
      return {width:title.width, height:title.height, text:title.characters,
        gap:row.flex.columnGap, copy:get("copy").fills[0].fillColor, custom:get("custom").fills[0].fillColor};
    `);
    const hashes = { grid, row: await png(p, ids.board, route + '-row'),
      title: await png(p, ids.title, route + '-title'), copy: await png(p, ids.copy, route + '-copy') };
    await delay(500);
    await adapter.close();
    const reopened = inspect(await file.read(), ids);
    return { initial, saved, live, reopened, hashes };
  } finally {
    await adapter.close(true);
  }
}

try {
  const plugin = await design('plugin'), browserless = await design('browserless');
  const hybrid = await design('hybrid');
  const matches = (['grid', 'row', 'title', 'copy'] as const).filter(k => plugin.hashes[k] === browserless.hashes[k]);
  await writeReport('write-design.json', { at: new Date().toISOString(), plugin, browserless, hybrid, matches });
  console.log('Identical PNGs', matches);
  assert.deepEqual(plugin.initial, browserless.initial);
  assert.deepEqual(hybrid.initial, plugin.initial);
  assert.deepEqual(hybrid.saved, plugin.saved);
  assert.deepEqual(hybrid.reopened, plugin.reopened);
  assert.deepEqual(hybrid.hashes, plugin.hashes);
  assert(matches.includes('grid'));
  assert.deepEqual(plugin.saved.flex, { gap: 26, actual: 26 });
  assert.equal(plugin.saved.text.positioned, label);
  assert.equal(plugin.saved.text.positionSize, '26px');
  assert.deepEqual(plugin.saved.component, { main: red, copy: red, custom: override, linked: true });
  // These negative controls describe 2.20.0. Recheck any change before expanding coverage.
  assert.equal(browserless.saved.flex.actual, browserless.initial.flex.actual);
  assert.equal(browserless.saved.text.positioned, browserless.initial.text.positioned);
  assert.equal(browserless.saved.component.copy, blue);
  assert.deepEqual(browserless.reopened.flex, browserless.saved.flex);
  assert.deepEqual(browserless.reopened.component, browserless.saved.component);
  assert.deepEqual(browserless.reopened.text, plugin.reopened.text);
  assert(matches.includes('title'));
  assert(!matches.includes('row') && !matches.includes('copy'));
  assert.equal(browserless.saved.component.custom, override);
  assert.equal(browserless.saved.component.linked, true);
} finally {
  await team.cleanup();
}
