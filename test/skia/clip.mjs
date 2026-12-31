// Test-only WebGL2 experiment, serialized by Playwright. The Penpot
// bundle, WASM and Plugin API stay unchanged. Only the canvas instance is
// instrumented during one export. No modified code runs in the gateway.
export function beginClip() {
  const canvas = document.querySelector('canvas#render[data-testid=canvas-wasm-shapes]');
  const gl = canvas?.getContext('webgl2');
  const stats = { read: 0, limited: 0, clearQuads: 0, skip: 0, draws: 0, rejected: 0, unknown: 0, stall: 0, span: 0 };
  if (!gl || gl.isContextLost()) return () => stats;
  // Avoid stacking wrappers or removing another probe's own properties.
  if (Object.keys(gl).some((key) => typeof gl[key] === 'function')) return () => stats;
  const get = (key) => gl.getParameter(key);
  const orig = new Map();
  // Missing = unknown coverage, null = a transparent target. A box is
  // trusted only for one draw on an empty scratch buffer. Unknown draws
  // invalidate the proof. They always go through WebGL unchanged.
  const known = new Map(),
    targets = new Map(),
    indices = new Map(),
    programs = new Map();
  let div0, div1, attr0, attr1, unit, pair, mask, stencil, depth, eq;
  let x, y, w, h, scissor, clipped, blend, transparent;
  let texture, target, element, array, current, vertex;
  let source, input, extra, start, end, off;
  function reset() {
    known.clear();
    targets.clear();
    programs.clear();
    indices.clear();
    source = vertex = input = extra = undefined;
    [x, y, w, h] = get(gl.VIEWPORT);
    scissor = get(gl.SCISSOR_BOX);
    clipped = gl.isEnabled(gl.SCISSOR_TEST);
    blend = gl.isEnabled(gl.BLEND);
    transparent = get(gl.COLOR_CLEAR_VALUE).every((c) => c === 0);
    texture = get(gl.TEXTURE_BINDING_2D);
    target = get(gl.DRAW_FRAMEBUFFER_BINDING);
    element = get(gl.ELEMENT_ARRAY_BUFFER_BINDING);
    array = get(gl.ARRAY_BUFFER_BINDING);
    current = get(gl.CURRENT_PROGRAM);
    div0 = gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_DIVISOR);
    div1 = gl.getVertexAttrib(1, gl.VERTEX_ATTRIB_ARRAY_DIVISOR);
    attr0 = gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_ENABLED);
    attr1 = gl.getVertexAttrib(1, gl.VERTEX_ATTRIB_ARRAY_ENABLED);
    unit = get(gl.ACTIVE_TEXTURE);
    if (unit !== gl.TEXTURE0) texture = null;
    stencil = gl.isEnabled(gl.STENCIL_TEST);
    depth = gl.isEnabled(gl.DEPTH_TEST);
    eq = get(gl.BLEND_EQUATION_RGB) === gl.FUNC_ADD && get(gl.BLEND_EQUATION_ALPHA) === gl.FUNC_ADD;
    pair =
      get(gl.BLEND_SRC_RGB) === gl.ONE &&
      get(gl.BLEND_SRC_ALPHA) === gl.ONE &&
      get(gl.BLEND_DST_RGB) === gl.ONE_MINUS_SRC_ALPHA &&
      get(gl.BLEND_DST_ALPHA) === gl.ONE_MINUS_SRC_ALPHA;
    mask = get(gl.COLOR_WRITEMASK).every(Boolean);
    off = false;
  }
  reset();

  function restore() {
    for (const [name, fn] of orig) {
      if (gl[name] === fn) delete gl[name];
    }
    if (start && end) stats.span = Math.round(end - start);
    stats.stall = Math.round(stats.stall);
    return { ...stats, off };
  }

  // One fingerprint per known pair of active Skia shaders on this Chromium build.
  // Only these geometry programs pass literal XY through sk_RTAdjust.
  // Never infer coverage from vertex stride alone.
  function kind() {
    if (programs.has(current)) return programs.get(current);
    const shaders = gl.getAttachedShaders(current);
    if (shaders?.length !== 2) return;
    const s = shaders
      .map((shader) => gl.getShaderSource(shader))
      .sort()
      .join('\n');
    let a = 0,
      b = 5381;
    for (let i = 0; i < s.length; i++) {
      a = (Math.imul(a, 31) + s.charCodeAt(i)) | 0;
      b = (Math.imul(b, 33) ^ s.charCodeAt(i)) | 0;
    }
    let type = {
      '745:139920902:-429845063': 'over',
      '582:367139745:118042280': 'zero',
      '1051:-1658702243:323938050': 'xy',
      '1087:1056325483:-50941294': 'xy',
      '1178:1762523703:935937170': 'xy',
      '1282:2123588088:718049819': 'xy',
    }[s.length + ':' + a + ':' + b];
    if (type) {
      const loc = gl.getUniformLocation(current, 'sk_RTAdjust');
      const u = loc && gl.getUniform(current, loc);
      const expected = type === 'over' ? [390, 844] : [1024, 1024];
      if (
        !u ||
        u[0] !== Math.fround(2 / expected[0]) ||
        u[1] !== -1 ||
        u[2] !== Math.fround(-2 / expected[1]) ||
        u[3] !== 1
      )
        type = undefined;
      if (type === 'over' && gl.getUniform(current, gl.getUniformLocation(current, 'uTextureSampler_0_S0')) !== 0)
        type = undefined;
    }
    if (!type) stats.unknown++;
    programs.set(current, type);
    return type;
  }
  // Use the actual index buffer for triangles, sequential vertices for
  // triangle strips. Limit this probe to the 390 x 844 fixture.
  function bound(n, offset, first) {
    if (
      !vertex ||
      input?.buffer !== array ||
      input.type !== gl.FLOAT ||
      offset % 2 ||
      (first === undefined && !element)
    )
      return;
    let buf = indices.get(element);
    if (!buf && first === undefined) {
      const size = gl.getBufferParameter(gl.ELEMENT_ARRAY_BUFFER, gl.BUFFER_SIZE);
      if (size > 65536 || !size || size % 2) return;
      buf = new Uint16Array(size / 2);
      gl.getBufferSubData(gl.ELEMENT_ARRAY_BUFFER, 0, buf);
      indices.set(element, buf);
    }
    if (first === undefined && offset / 2 + n > buf.length) return;
    let left = Infinity,
      top = Infinity,
      right = -Infinity,
      bottom = -Infinity;
    for (let i = offset / 2; i < offset / 2 + n; i++) {
      const j = (input.base + input.stride * (first === undefined ? buf[i] : first + i)) / 4,
        px = vertex[j],
        py = vertex[j + 1];
      left = Math.min(left, px);
      top = Math.min(top, py);
      right = Math.max(right, px);
      bottom = Math.max(bottom, py);
    }
    if (!(left <= right && top <= bottom)) return;
    const r = [Math.floor(left) - 2, Math.floor(top) - 2, Math.ceil(right) + 2, Math.ceil(bottom) + 2];
    if (r[0] < 0 || r[1] < 0 || r[2] > 390 || r[3] > 844) return;
    return r;
  }
  // The texture and color attribute must come from the same buffer as XY.
  // The UV corners must map the 1024 x 1024 scratch surface exactly.
  function identity(first) {
    if (
      extra?.buffer !== array ||
      extra.type !== gl.FLOAT ||
      extra.size !== 2 ||
      extra.stride !== 16 ||
      extra.base !== input?.base + 8
    )
      return false;
    if (!vertex || input?.buffer !== array || input.stride !== 16 || input.type !== gl.FLOAT) return false;
    const start = input.base / 4 + first * 4;
    return [0, 0, 0, 1, 0, 1024, 0, 0, 1024, 0, 1, 1, 1024, 1024, 1, 0].every((v, i) => vertex[start + i] === v);
  }
  // A transparent overwrite may be restricted only when its quad fully
  // covers the previous dirty rectangle, including the two-pixel padding.
  function covers(first, r) {
    if (
      extra?.buffer !== array ||
      extra.type !== gl.UNSIGNED_BYTE ||
      extra.size !== 4 ||
      !extra.norm ||
      extra.stride !== 12 ||
      extra.base !== input?.base + 8
    )
      return false;
    if (!vertex || input?.buffer !== array || input.stride !== 12 || input.type !== gl.FLOAT) return false;
    const i = input.base / 4 + first * 3,
      v = vertex;
    return (
      v[i] <= r[0] &&
      v[i + 1] <= r[1] &&
      v[i + 9] >= r[2] &&
      v[i + 10] >= r[3] &&
      v[i] === v[i + 3] &&
      v[i + 1] === v[i + 7] &&
      v[i + 4] === v[i + 10] &&
      v[i + 6] === v[i + 9] &&
      [2, 5, 8, 11].every((j) => Object.is(v[i + j], 0))
    );
  }
  // The original draw runs exactly once. Restore scissor state even on
  // failure. A redundant transparent clear is the sole skipped operation.
  function hook(name, before) {
    const fn = gl[name];
    if (typeof fn !== 'function') return;
    const wrap = function (...args) {
      if (!off) {
        let box;
        try {
          box = before(...args);
          if (off) stats.disabled = name;
        } catch {
          stats.disabled = 'probe error';
          off = true;
        }
        if (box === true) return;
        if (Array.isArray(box)) {
          glBase.enable.call(gl, gl.SCISSOR_TEST);
          glBase.scissor.call(gl, box[0], h - box[3], box[2] - box[0], box[3] - box[1]);
          try {
            return fn.apply(gl, args);
          } finally {
            glBase.scissor.apply(gl, scissor);
            glBase.disable.call(gl, gl.SCISSOR_TEST);
          }
        }
      }
      if (name === 'readPixels') {
        const t = performance.now();
        try {
          return fn.apply(gl, args);
        } finally {
          end = performance.now();
          stats.stall += end - t;
          if (args[2] === 390 && args[3] === 844) stats.read++;
          known.clear();
          source = undefined;
          if (off) reset();
        }
      }
      return fn.apply(gl, args);
    };
    orig.set(name, wrap);
    gl[name] = wrap;
  }
  const glBase = { enable: gl.enable, disable: gl.disable, scissor: gl.scissor };
  hook('bindVertexArray', () => {
    off = true;
  });
  hook('copyBufferSubData', () => {
    vertex = undefined;
    indices.clear();
  });
  hook('colorMask', (...b) => {
    mask = b.every(Boolean);
  });
  hook('blendEquation', (x) => {
    eq = x === gl.FUNC_ADD;
  });
  hook('blendEquationSeparate', (x, y) => {
    eq = x === gl.FUNC_ADD && y === gl.FUNC_ADD;
  });
  hook('blendFunc', (x, y) => {
    pair = x === gl.ONE && y === gl.ONE_MINUS_SRC_ALPHA;
  });
  hook('blendFuncSeparate', (x, y, u, v) => {
    pair = x === gl.ONE && u === x && y === gl.ONE_MINUS_SRC_ALPHA && v === y;
  });
  hook('vertexAttribIPointer', (i) => {
    if (i === 0) input = undefined;
    if (i === 1) extra = undefined;
  });
  hook('vertexAttribDivisor', (i, d) => {
    if (i === 0) div0 = d;
    if (i === 1) div1 = d;
  });
  for (const name of ['enableVertexAttribArray', 'disableVertexAttribArray'])
    hook(name, (i) => {
      if (i === 0) attr0 = name === 'enableVertexAttribArray';
      if (i === 1) attr1 = name === 'enableVertexAttribArray';
    });
  for (const name of [
    'drawArraysInstanced',
    'drawElementsInstanced',
    'drawRangeElements',
    'blitFramebuffer',
    'clearBufferfv',
    'clearBufferiv',
    'clearBufferuiv',
    'clearBufferfi',
    'framebufferRenderbuffer',
    'invalidateFramebuffer',
    'invalidateSubFramebuffer',
  ])
    hook(name, () => {
      known.delete(target);
      targets.delete(target);
      source = undefined;
    });
  for (const name of ['enable', 'disable'])
    hook(name, (k) => {
      if (k === gl.SCISSOR_TEST) clipped = name === 'enable';
      if (k === gl.BLEND) blend = name === 'enable';
      if (k === gl.DEPTH_TEST) depth = name === 'enable';
      if (k === gl.STENCIL_TEST) stencil = name === 'enable';
    });
  hook('activeTexture', (u) => {
    unit = u;
  });
  hook('bindTexture', (k, t) => {
    if (k === gl.TEXTURE_2D && unit === gl.TEXTURE0) texture = t;
  });
  hook('useProgram', (p) => {
    current = p;
  });
  for (const name of ['uniform4f', 'uniform4fv', 'uniform1i'])
    hook(name, () => {
      programs.delete(current);
    });
  hook('bindFramebuffer', (k, f) => {
    if (k !== gl.READ_FRAMEBUFFER) target = f;
  });
  hook('framebufferTexture2D', () => {
    known.delete(target);
    targets.delete(target);
  });
  hook('viewport', (a, b, c, d) => {
    x = a;
    y = b;
    w = c;
    h = d;
  });
  hook('scissor', (...a) => {
    scissor = a;
  });
  hook('clearColor', (...c) => {
    transparent = c.every((v) => v === 0);
  });
  hook('clear', (flags) => {
    if (target && mask && !clipped && transparent && flags === gl.COLOR_BUFFER_BIT) {
      if (known.get(target) === null) {
        stats.skip++;
        return true;
      }
      known.set(target, null);
    } else known.delete(target);
    source = undefined;
  });
  hook('bindBuffer', (k, b) => {
    if (k === gl.ARRAY_BUFFER && b !== array) {
      array = b;
      vertex = undefined;
    }
    if (k === gl.ELEMENT_ARRAY_BUFFER) element = b;
  });
  hook('bufferData', (k) => {
    if (k === gl.ARRAY_BUFFER) vertex = undefined;
    if (k === gl.ELEMENT_ARRAY_BUFFER) indices.delete(element);
  });
  hook('bufferSubData', (k, to, v, from, n) => {
    if (k === gl.ARRAY_BUFFER) vertex = undefined;
    if (k === gl.ELEMENT_ARRAY_BUFFER) indices.delete(element);
    if (to !== 0 || v.BYTES_PER_ELEMENT !== 1 || !n || n > 262144 || n % 4) return;
    const b = new Uint8Array(v.buffer, v.byteOffset + from, n).slice().buffer;
    if (k === gl.ARRAY_BUFFER) {
      vertex = new Float32Array(b);
      if (!start) start = performance.now();
    }
    if (k === gl.ELEMENT_ARRAY_BUFFER) indices.set(element, new Uint16Array(b));
  });
  hook('vertexAttribPointer', (i, count, type, norm, stride, base) => {
    if (i === 1) extra = { buffer: array, size: count, type, stride, base, norm };
    if (i === 0) input = count === 2 && stride > 0 ? { buffer: array, type, stride, base } : undefined;
  });
  function remember(r) {
    if (!targets.has(target))
      targets.set(
        target,
        gl.getFramebufferAttachmentParameter(
          gl.FRAMEBUFFER,
          gl.COLOR_ATTACHMENT0,
          gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME
        )
      );
    source = target;
    known.set(target, r);
  }
  hook('drawElements', (op, n, ty, offset) => {
    stats.draws++;
    source = undefined;
    const empty = known.get(target) === null;
    known.delete(target);
    if (
      !empty ||
      !target ||
      div0 ||
      !attr0 ||
      depth ||
      stencil ||
      clipped ||
      x ||
      y ||
      w !== 1024 ||
      h !== 1024 ||
      op !== gl.TRIANGLES ||
      ty !== gl.UNSIGNED_SHORT ||
      kind() !== 'xy'
    ) {
      stats.rejected++;
      return;
    }
    const r = bound(n, offset);
    if (!r) {
      stats.rejected++;
      return;
    }
    remember(r);
  });
  hook('drawArrays', (op, first, n) => {
    stats.draws++;
    const previous = source;
    source = undefined;
    const dirty = known.get(target);
    known.delete(target);
    if (
      !target ||
      !mask ||
      div0 ||
      div1 ||
      !attr0 ||
      !attr1 ||
      depth ||
      stencil ||
      clipped ||
      x ||
      y ||
      op !== gl.TRIANGLE_STRIP ||
      n !== 4 ||
      !vertex
    )
      return;
    if (w === 1024 && h === 1024 && dirty === null && kind() === 'xy') {
      const r = bound(n, 0, first);
      if (r) {
        remember(r);
      }
      return;
    }
    if (
      w === 390 &&
      h === 844 &&
      previous &&
      texture &&
      targets.get(previous) === texture &&
      blend &&
      eq &&
      pair &&
      kind() === 'over' &&
      identity(first) &&
      known.get(previous)
    ) {
      stats.limited++;
      return known.get(previous);
    }
    if (w === 1024 && h === 1024 && dirty && !blend && kind() === 'zero' && covers(first, dirty)) {
      stats.clearQuads++;
      known.set(target, null);
      return dirty;
    }
  });
  hook('readPixels', () => {});
  return restore;
}
