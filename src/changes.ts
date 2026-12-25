import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { DocumentTarget } from './document.js';
import { GatewayError } from './errors.js';

export const rootId = '00000000-0000-0000-0000-000000000000';
const uuid = z.string().uuid().toLowerCase();
const temporary = z.string().regex(/^\$[A-Za-z][A-Za-z0-9_-]{0,63}$/);
const id = z.union([uuid, temporary]);
const name = z.string().min(1).max(255).regex(/\S/);
const color = z.string().regex(/^#[\da-fA-F]{6}$/).toLowerCase();
const gap = z.number().int().min(0).max(10000);
const coordinate = z.number().finite().min(-1_000_000).max(1_000_000);
const dimension = z.number().finite().min(1).max(100_000);
const text = z.string().min(1).max(4096).regex(/^[^\r\n]+$/);
const fontSize = z.number().int().min(1).max(1000);
const origin = { tempId: temporary, name, x: coordinate, y: coordinate };
const box = { ...origin, width: dimension, height: dimension, color };
const operation = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('create_rectangle'), ...box, parentId: id.optional() }),
  z.strictObject({ type: z.literal('create_board'), ...box, direction: z.enum(['row', 'column']).optional() }),
  z.strictObject({ type: z.literal('create_text'), ...origin, text, fontSize, parentId: id.optional() }),
  z.strictObject({ type: z.literal('create_instance'), ...origin, mainId: uuid, parentId: id.optional() }),
  z.strictObject({ type: z.literal('rename'), id, name }),
  z.strictObject({ type: z.literal('set_fill'), id, color }),
  z.strictObject({ type: z.literal('set_text'), id, text, fontSize: fontSize.optional() }),
  z.strictObject({ type: z.literal('set_flex_gap'), id, rowGap: gap.optional(), columnGap: gap.optional() }),
]);
export const batchSchema = z.strictObject({
  url: z.string().max(4096), pageId: uuid.optional(),
  mode: z.enum(['auto', 'browser', 'browserless']).default('auto'),
  dryRun: z.boolean().default(false),
  expectedSnapshotId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  queueId: uuid.optional(),
  operations: z.array(operation).min(1).max(1000),
});
export type Batch = z.output<typeof batchSchema>;
export type BatchInput = z.input<typeof batchSchema>;
type Shape = Record<string, unknown>;
export interface Snapshot {
  snapshotId: string;
  fileId: string;
  pageId: string;
  version: number;
  revn: number;
  vern: number;
  objects: Record<string, Shape>;
}
export interface ChangeStore {
  readonly writeMode: 'auto' | 'browser';
  snapshot(target: DocumentTarget): Promise<Snapshot>;
  submit(before: Snapshot, changes: Change[]): Promise<void>;
}

type Geometry = { x: number; y: number; width: number; height: number };
interface Patch {
  id: string;
  create?: { x: number; y: number; parentId?: string } & (
    | { kind: 'rect' | 'frame'; width: number; height: number; direction?: 'row' | 'column' }
    | { kind: 'text' }
    | { kind: 'instance'; mainId: string; componentId: string }
  );
  name?: string;
  color?: string;
  text?: string;
  fontSize?: number;
  rowGap?: number;
  columnGap?: number;
}
export interface Plan {
  route: 'browserless' | 'browser';
  reason: string;
  patches: Patch[];
}

export function conflict() {
  return new GatewayError('WRITE_CONFLICT', 'The design changed before dispatch. No edits ran. Read it again before replanning.');
}

function invalid(index: number, message: string): never {
  throw new GatewayError('INVALID_CHANGE', message, false, { operationIndex: index });
}

// Keep direct writes to the geometry and fields validated by the 2.20 study.
function independent(s: Shape, root: Shape) {
  return s.type === 'rect' && s.parentId === rootId && s.frameId === rootId && !root.layout &&
    !s.rotation && !s.flipX && !s.flipY && !s.componentId && !s.shapeRef && !s.componentRoot &&
    !s.mainInstance && !s.appliedTokens && !s.layoutItemAbsolute && !s.constraintsH && !s.constraintsV;
}

export function planBatch(batch: Batch, before: Snapshot, browserOnly: boolean, liveEditor: boolean): Plan {
  if (batch.expectedSnapshotId && batch.expectedSnapshotId !== before.snapshotId) throw conflict();
  let reason = browserOnly ? 'server_policy' : batch.mode === 'browser' ? 'requested' :
    liveEditor ? 'active_editor' : before.version !== 67 ? 'file_format' : '';
  const patches = new Map<string, Patch>();
  const root = before.objects[rootId];
  if (root?.id !== rootId || root.type !== 'frame') throw new GatewayError('BACKEND_INCOMPATIBLE', 'Invalid page root.');
  for (const [index, op] of batch.operations.entries()) {
    if ('tempId' in op) {
      const { tempId, x, y } = op;
      if (patches.has(tempId)) invalid(index, 'Duplicate tempId.');
      const parentId = 'parentId' in op ? op.parentId : undefined;
      if (parentId) {
        const parent = before.objects[parentId];
        if (patches.get(parentId)?.create?.kind !== 'frame' &&
            (!parent || parent.id !== parentId || parentId === rootId || parent.type !== 'frame' ||
             parent.parentId !== rootId || parent.blocked || parent.componentId || parent.shapeRef || parent.layout === 'grid'))
          invalid(index, 'Choose an unlocked top-level board outside a component or a board created earlier in this batch.');
      }
      if (op.type !== 'create_rectangle' || parentId) reason ||= 'design_dependencies';
      const patch: Patch = { id: tempId, name: op.name };
      switch (op.type) {
        case 'create_rectangle':
        case 'create_board':
          patch.create = { kind: op.type === 'create_rectangle' ? 'rect' : 'frame', x, y,
            width: op.width, height: op.height, parentId, direction: op.type === 'create_board' ? op.direction : undefined };
          patch.color = op.color;
          break;
        case 'create_text':
          patch.create = { kind: 'text', x, y, parentId };
          patch.text = op.text;
          patch.fontSize = op.fontSize;
          break;
        case 'create_instance': {
          const main = before.objects[op.mainId];
          if (main?.id !== op.mainId || main.mainInstance !== true || main.componentFile !== before.fileId ||
              typeof main.componentId !== 'string') invalid(index, 'Choose a local main component on this page.');
          patch.create = { kind: 'instance', x, y, parentId, mainId: op.mainId, componentId: main.componentId };
          break;
        }
      }
      patches.set(tempId, patch);
      continue;
    }
    const { id } = op;
    if (id === rootId) invalid(index, 'The page root cannot be edited.');
    const patch = patches.get(id) ?? { id };
    const shape = before.objects[id];
    if (!patch.create) {
      if (id.startsWith('$')) invalid(index, 'Create the temporary object before referencing it.');
      if (shape?.id !== id) invalid(index, 'Target not found on this page.');
      if (shape.blocked) invalid(index, 'The target is locked.');
      if (!independent(shape, root)) reason ||= 'design_dependencies';
    }
    const kind = patch.create?.kind ?? shape.type;
    switch (op.type) {
      case 'rename': patch.name = op.name; break;
      case 'set_fill':
        if (!['rect', 'frame', 'circle', 'path'].includes(String(kind)))
          invalid(index, 'Solid fills require a rectangle, board, ellipse or path.');
        patch.color = op.color;
        break;
      case 'set_text':
        if (kind !== 'text') invalid(index, 'set_text requires a text layer.');
        patch.text = op.text;
        if (op.fontSize !== undefined) patch.fontSize = op.fontSize;
        break;
      case 'set_flex_gap':
        if (patch.create ? patch.create.kind !== 'frame' || !patch.create.direction :
            shape.type !== 'frame' || shape.layout !== 'flex') invalid(index, 'Select a Flex board.');
        if (op.columnGap === undefined && op.rowGap === undefined) invalid(index, 'Specify rowGap or columnGap.');
        if (op.columnGap !== undefined) patch.columnGap = op.columnGap;
        if (op.rowGap !== undefined) patch.rowGap = op.rowGap;
        break;
    }
    patches.set(id, patch);
  }
  if (reason && batch.mode === 'browserless') throw new GatewayError('BROWSER_REQUIRED',
    'This batch needs the official plugin. No changes were submitted.', false, { reason });
  return { route: reason ? 'browser' : 'browserless', reason: reason || 'independent_rectangles', patches: [...patches.values()] };
}

const matrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
const fills = (fillColor: string) => [{ fillColor, fillOpacity: 1 }];
export function rectangle(id: string, name: string, color: string, { x, y, width, height }: Geometry) {
  return {
    type: 'add-obj' as const, id, parentId: rootId, frameId: rootId,
    obj: {
      id, name, parentId: rootId, frameId: rootId, type: 'rect', x, y, width, height,
      rotation: 0, transform: matrix, transformInverse: matrix,
      points: [{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }],
      selrect: { x, y, width, height, x1: x, y1: y, x2: x + width, y2: y + height },
      r1: 0, r2: 0, r3: 0, r4: 0, proportion: 1, proportionLock: false, fills: fills(color), strokes: [],
    },
  };
}

export type Change = ReturnType<typeof rectangle> | {
  type: 'mod-obj'; id: string; operations: { type: 'set'; attr: 'name' | 'fills'; val: unknown }[];
};
export type IdMap = Record<string, string>;

export function directChanges(plan: Plan) {
  if (plan.route !== 'browserless') throw new Error('Expected direct plan');
  const tempIdToRealId: IdMap = {};
  const changes = plan.patches.map<Change>(p => {
    if (p.create) {
      if (p.create.kind !== 'rect' || p.create.parentId) throw new Error('Expected an independent rectangle');
      const id = tempIdToRealId[p.id] = randomUUID();
      return rectangle(id, p.name!, p.color!, p.create);
    }
    const change: Change = { type: 'mod-obj', id: p.id, operations: [] };
    if (p.name !== undefined) change.operations.push({ type: 'set', attr: 'name', val: p.name });
    if (p.color) change.operations.push({ type: 'set', attr: 'fills', val: fills(p.color) });
    return change;
  });
  return { changes, tempIdToRealId };
}

// User strings are data. Resolve and check all existing targets before the first setter.
export function pluginCode(plan: Plan) {
  return `const patches=${JSON.stringify(plan.patches)};
const shapes=new Map(), components=new Map(), ids={};
function existing(id){
  if(!shapes.has(id)) shapes.set(id,penpotUtils.findShapeById(id));
  return shapes.get(id);
}
for(const p of patches){
  const c=p.create;
  if(!c){
    const s=existing(p.id);
    if(!s || s.id!==p.id || s.blocked ||
       ((p.rowGap!==undefined || p.columnGap!==undefined) && !s.flex)) return {conflict:true};
  }
  if(c?.parentId && !c.parentId.startsWith('$')){
    const board=existing(c.parentId);
    if(!board || board.blocked || typeof board.appendChild!=='function') return {conflict:true};
  }
  if(c?.kind==='instance' && !components.has(c.componentId)){
    const component=penpot.library.local.components.find(item=>item.id===c.componentId);
    if(!component || component.mainInstance()?.id!==c.mainId) return {conflict:true};
    components.set(c.componentId,component);
  }
}
for(const p of patches){
  const c=p.create;
  let s=shapes.get(p.id);
  if(c){
    if(c.kind==='frame')s=penpot.createBoard();
    if(c.kind==='rect')s=penpot.createRectangle();
    if(c.kind==='text')s=penpot.createText(p.text);
    if(c.kind==='instance')s=components.get(c.componentId).instance();
    shapes.set(p.id,s);
    ids[p.id]=s.id;
    s.x=c.x;s.y=c.y;
    if(c.width!==undefined)s.resize(c.width,c.height);
    if(c.direction)s.addFlexLayout().dir=c.direction;
  }
  if(p.name!==undefined)s.name=p.name;
  if(p.color)s.fills=[{fillColor:p.color,fillOpacity:1}];
  if(p.text!==undefined && !c)s.characters=p.text;
  if(p.fontSize!==undefined)s.fontSize=String(p.fontSize);
  if(p.rowGap!==undefined)s.flex.rowGap=p.rowGap;
  if(p.columnGap!==undefined)s.flex.columnGap=p.columnGap;
  if(c?.parentId){
    const parent=shapes.get(c.parentId);
    if(parent.flex)parent.flex.appendChild(s);
    else parent.appendChild(s);
  }
}
return {ids};`;
}

export function unconfirmed() {
  return new GatewayError('SAVE_UNCONFIRMED',
    'The full batch could not be verified. It may have partially applied. Check read_document and recovery before continuing. Do not resend.', true);
}

export function verifyBatch(before: Snapshot, after: Snapshot, plan: Plan, ids: IdMap): string[] {
  if (before.fileId !== after.fileId || before.pageId !== after.pageId || after.vern !== before.vern ||
      after.revn < before.revn || (plan.route === 'browserless' && after.revn !== before.revn + 1)) throw unconfirmed();
  const created = plan.patches.filter(p => p.create);
  if (Object.keys(ids).length !== created.length || created.some(p => !Object.hasOwn(ids, p.id)))
    throw unconfirmed();
  const result = new Set<string>();
  const members = new Map<string, Set<string>>();
  const flexChildren = new Map<string, string[]>();
  for (const p of plan.patches) {
    const id = p.create ? ids[p.id] : p.id;
    const s = after.objects[id];
    if (!s || s.id !== id || result.has(id)) throw unconfirmed();
    result.add(id);
    if (p.create) {
      const c = p.create;
      const parentId = c.parentId ? ids[c.parentId] ?? c.parentId : rootId;
      const parent = after.objects[parentId];
      if (!uuid.safeParse(id).success || before.objects[id] || s.type !== (c.kind === 'instance' ? 'frame' : c.kind) ||
          s.frameId !== parentId || s.parentId !== parentId || !Array.isArray(parent?.shapes)) throw unconfirmed();
      if (!members.has(parentId)) members.set(parentId, new Set(parent.shapes));
      if (!members.get(parentId)!.has(id)) throw unconfirmed();
      if (c.kind === 'frame' && c.direction) flexChildren.set(id, []);
      flexChildren.get(parentId)?.push(id);
      if (c.kind === 'instance' && (s.shapeRef !== c.mainId || s.componentId !== c.componentId)) throw unconfirmed();
      if (c.kind === 'frame' && c.direction && (s.layout !== 'flex' || s.layoutFlexDir !== c.direction)) throw unconfirmed();
      // Positions of Flex children are derived by the editor, not the supplied canvas coordinates.
      const geometry = { ...(!parent.layout ? { x: c.x, y: c.y } : {}),
        ...('width' in c ? { width: c.width, height: c.height } : {}) };
      for (const [k, v] of Object.entries(geometry)) {
        const actual = s[k];
        if (typeof actual !== 'number' || Math.abs(actual - v) > Math.max(.001, Math.abs(v) * 1e-6)) throw unconfirmed();
      }
    }
    if (p.name !== undefined && p.name !== s.name) throw unconfirmed();
    if (p.color && (!Array.isArray(s.fills) || s.fills.length !== 1 ||
        s.fills[0].fillColor?.toLowerCase() !== p.color || s.fills[0].fillOpacity !== 1)) throw unconfirmed();
    const gaps = s.layoutGap as Shape | undefined;
    if ((p.rowGap !== undefined && p.rowGap !== gaps?.rowGap) ||
        (p.columnGap !== undefined && p.columnGap !== gaps?.columnGap)) throw unconfirmed();
    if (p.text !== undefined) {
      const runs = (s.content as {children?: {children: {children: Shape[]}[]}[]})?.children
        ?.flatMap(group => group.children.flatMap(para => para.children));
      if (!runs || runs.map(run => run.text).join('') !== p.text ||
        (p.fontSize !== undefined && runs.some(run => run.fontSize !== String(p.fontSize)))) throw unconfirmed();
    }
  }
  // Penpot stores children of forward Flex layouts in reverse paint order.
  for (const [board, children] of flexChildren) {
    const stored = after.objects[board].shapes;
    if (children.length && (!Array.isArray(stored) || stored.length !== children.length ||
        !children.every((child, i) => stored[children.length - 1 - i] === child))) throw unconfirmed();
  }
  return [...result];
}
