import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { root, type Change, type Snapshot } from './fixture.js';
import { modify, type Plan } from './queue.js';

const matrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
const width = 32, height = 16;
export const blue = '#2468ac', red = '#cd5041';
export const fill = (fillColor: string) => [{ fillColor, fillOpacity: 1 }];

// Independent of the editor. Deliberately limited to unrotated root rectangles.
function rectangle(i: number): Change {
  const id = randomUUID();
  const x = (i % 40) * 40, y = Math.floor(i / 40) * 24;
  return {
    type: 'add-obj', id, parentId: root, frameId: root,
    obj: {
      id, parentId: root, frameId: root, type: 'rect', name: 'Box ' + i,
      x, y, width, height, rotation: 0, transform: matrix, transformInverse: matrix,
      points: [{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }],
      selrect: { x, y, width, height, x1: x, y1: y, x2: x + width, y2: y + height },
      r1: 0, r2: 0, r3: 0, r4: 0, proportion: 1, proportionLock: false,
      fills: fill(blue), strokes: [],
    },
  };
}

export function addBoxes(n: number): Plan {
  return before => {
    assert.equal(Object.keys(before.objects).length, 1);
    const changes = Array.from({ length: n }, (_, i) => rectangle(i));
    return {
      changes,
      verify: after => {
        assert.deepEqual(after.objects[root].shapes, changes.map(c => c.id));
        checkBoxes(after, n, 0);
      },
    };
  };
}

export const pluginAdd = (n: number) => `
  for (let i=0; i<${n}; i++) {
    const s=penpot.createRectangle();
    s.name='Box '+i; s.x=(i%40)*40; s.y=Math.floor(i/40)*24; s.resize(${width},${height});
    s.fills=${JSON.stringify(fill(blue))};
  }
  return ${n};`;

export function paintBoxes(n: number, round: number, count = n): Plan {
  return before => {
    const ids = before.objects[root].shapes!;
    assert.equal(ids.length, n);
    return {
      changes: ids.slice(0, count).map((id, i) => modify(id, {
        name: 'Round ' + round + ' Box ' + i, fills: fill(round % 2 ? red : blue),
      })),
      verify: after => checkBoxes(after, n, round, count),
    };
  };
}

export const pluginPaint = (n: number, round: number, count = n) => `
  const shapes=penpot.root.children;
  if(shapes.length!==${n}) throw Error('Unexpected fixture size');
  for (let i=0; i<${count}; i++) {
    const s=shapes[i];
    s.name='Round ${round} Box '+i;
    s.fills=${JSON.stringify(fill(round % 2 ? red : blue))};
  }
  return ${count};`;

export function checkBoxes({ objects }: Snapshot, n: number, round: number, count = n) {
  const ids = objects[root].shapes!;
  assert.equal(ids.length, n);
  assert.equal(Object.keys(objects).length, n + 1);
  for (const [i, id] of ids.entries()) {
    const box = objects[id];
    assert.equal(box.id, id);
    assert.equal(box.parentId, root);
    assert.equal(box.frameId, root);
    assert.equal(box.type, 'rect');
    const paint = i < count ? round : 0;
    assert.equal(box.name, (paint ? 'Round ' + paint + ' ' : '') + 'Box ' + i);
    assert.deepEqual(box.fills, fill(paint % 2 ? red : blue));
    const x = (i % 40) * 40, y = Math.floor(i / 40) * 24;
    const near = (a: number, b: number) => assert(Math.abs(a - b) < .001, a + ' differs from ' + b);
    near(box.x, x); near(box.y, y); near(box.width, width); near(box.height, height);
    const bounds = box.selrect as Record<string, number>;
    near(bounds.x1, x); near(bounds.y1, y); near(bounds.x2, x + width); near(bounds.y2, y + height);
    const points = box.points as { x: number; y: number }[];
    assert.equal(points.length, 4);
    points.forEach((p, j) => {
      near(p.x, x + (j === 1 || j === 2 ? width : 0));
      near(p.y, y + (j >= 2 ? height : 0));
    });
  }
}
