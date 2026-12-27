/**
 * 极简 glTF 2.0 / GLB 解析器（Z-up，单位米）
 * 仅支持本工程预置的 POSITION / NORMAL / indices / baseColorFactor 格式，
 * 无第三方依赖，读取结果缓存于内存中。
 */
const cache = {};

function readAccessor(bytes, gltf, binStart, accessorIndex) {
  const acc = gltf.accessors[accessorIndex];
  const view = gltf.bufferViews[acc.bufferView];
  const numComponents = acc.type === 'SCALAR' ? 1 : acc.type === 'VEC2' ? 2 : acc.type === 'VEC3' ? 3 : 4;
  const compSize = acc.componentType === 5126 || acc.componentType === 5125 ? 4 : acc.componentType === 5123 ? 2 : 1;
  const start = binStart + (view.byteOffset || 0) + (acc.byteOffset || 0);
  const count = acc.count * numComponents;
  const dv = new DataView(bytes.buffer, bytes.byteOffset + start, count * compSize);
  let out;
  if (acc.componentType === 5126) {
    out = new Float32Array(count);
    for (let i = 0; i < count; i++) out[i] = dv.getFloat32(i * 4, true);
  } else if (acc.componentType === 5123) {
    out = new Uint16Array(count);
    for (let i = 0; i < count; i++) out[i] = dv.getUint16(i * 2, true);
  } else if (acc.componentType === 5125) {
    out = new Uint32Array(count);
    for (let i = 0; i < count; i++) out[i] = dv.getUint32(i * 4, true);
  } else {
    out = new Uint8Array(count);
    for (let i = 0; i < count; i++) out[i] = dv.getUint8(i);
  }
  return out;
}

function parseGLB(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const dv = new DataView(arrayBuffer);
  if (bytes.length < 20 || dv.getUint32(0, true) !== 0x46546C67) {
    throw new Error('不是有效的 GLB 文件');
  }
  let offset = 12;
  let gltf = null;
  let binStart = 0;
  while (offset + 8 <= bytes.length) {
    const len = dv.getUint32(offset, true);
    const type = dv.getUint32(offset + 4, true);
    const dataStart = offset + 8;
    if (type === 0x4E4F534A) {
      const text = String.fromCharCode.apply(null, bytes.subarray(dataStart, dataStart + len));
      gltf = JSON.parse(text);
    } else if (type === 0x004E4942) {
      binStart = dataStart;
    }
    offset = dataStart + len;
  }
  if (!gltf || !gltf.meshes) {
    throw new Error('GLB 缺少 JSON 或网格数据');
  }
  const primitives = [];
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const meshes = gltf.meshes;
  for (let m = 0; m < meshes.length; m++) {
    const prims = meshes[m].primitives || [];
    for (let p = 0; p < prims.length; p++) {
      const prim = prims[p];
      const pos = readAccessor(bytes, gltf, binStart, prim.attributes.POSITION);
      const nrm = prim.attributes.NORMAL !== undefined
        ? readAccessor(bytes, gltf, binStart, prim.attributes.NORMAL)
        : null;
      const idx = prim.indices !== undefined
        ? readAccessor(bytes, gltf, binStart, prim.indices)
        : null;
      const mat = prim.material !== undefined && gltf.materials
        ? gltf.materials[prim.material]
        : null;
      const factor = mat && mat.pbrMetallicRoughness && mat.pbrMetallicRoughness.baseColorFactor;
      const color = factor
        ? [Math.round(factor[0] * 255), Math.round(factor[1] * 255), Math.round(factor[2] * 255)]
        : [180, 150, 120];
      for (let i = 0; i < pos.length; i += 3) {
        for (let k = 0; k < 3; k++) {
          if (pos[i + k] < min[k]) min[k] = pos[i + k];
          if (pos[i + k] > max[k]) max[k] = pos[i + k];
        }
      }
      primitives.push({ positions: pos, normals: nrm, indices: idx, color: color });
    }
  }
  return {
    primitives: primitives,
    bounds: { min: min, max: max },
    dimensions: {
      width: max[0] - min[0],
      depth: max[1] - min[1],
      height: max[2] - min[2],
    },
  };
}

function loadModel(path) {
  if (cache[path]) return Promise.resolve(cache[path]);
  return new Promise(function (resolve) {
    wx.getFileSystemManager().readFile({
      filePath: path,
      success: function (res) {
        try {
          const mesh = parseGLB(res.data);
          cache[path] = mesh;
          resolve(mesh);
        } catch (e) {
          console.warn('[glb-loader] parse failed', path, e);
          resolve(null);
        }
      },
      fail: function (e) {
        console.warn('[glb-loader] read failed', path, e);
        resolve(null);
      },
    });
  });
}

function createFallbackMesh(dims, hexColor) {
  const w = dims.width / 2;
  const d = dims.depth / 2;
  const h = dims.height;
  const rgb = [
    parseInt(hexColor.slice(1, 3), 16),
    parseInt(hexColor.slice(3, 5), 16),
    parseInt(hexColor.slice(5, 7), 16),
  ];
  const faces = [
    [[-w, -d, h], [w, -d, h], [w, d, h], [-w, d, h], [0, 0, 1]],
    [[-w, -d, 0], [w, -d, 0], [w, -d, h], [-w, -d, h], [0, -1, 0]],
    [[w, d, 0], [-w, d, 0], [-w, d, h], [w, d, h], [0, 1, 0]],
    [[-w, d, 0], [-w, -d, 0], [-w, -d, h], [-w, d, h], [-1, 0, 0]],
    [[w, -d, 0], [w, d, 0], [w, d, h], [w, -d, h], [1, 0, 0]],
  ];
  const primitives = [];
  for (let i = 0; i < faces.length; i++) {
    const f = faces[i];
    const pos = new Float32Array(12);
    const nrm = new Float32Array(12);
    for (let k = 0; k < 4; k++) {
      pos[k * 3] = f[k][0];
      pos[k * 3 + 1] = f[k][1];
      pos[k * 3 + 2] = f[k][2];
      nrm[k * 3] = f[4][0];
      nrm[k * 3 + 1] = f[4][1];
      nrm[k * 3 + 2] = f[4][2];
    }
    primitives.push({
      positions: pos,
      normals: nrm,
      indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
      color: rgb,
    });
  }
  return {
    primitives: primitives,
    bounds: { min: [-w, -d, 0], max: [w, d, h] },
    dimensions: dims,
  };
}

module.exports = {
  parseGLB,
  loadModel,
  createFallbackMesh,
};
