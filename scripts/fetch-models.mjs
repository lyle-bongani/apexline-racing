import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const publicDir = path.join(root, 'client', 'public');
const dracoDest = path.join(publicDir, 'draco', 'gltf');
const modelsDest = path.join(publicDir, 'models');
const envDest = path.join(modelsDest, 'env');
const envTexDest = path.join(envDest, 'Textures');

fs.mkdirSync(dracoDest, { recursive: true });
fs.mkdirSync(modelsDest, { recursive: true });
fs.mkdirSync(envDest, { recursive: true });
fs.mkdirSync(envTexDest, { recursive: true });

// 1. Copy local Draco decoder files from node_modules/three
const dracoSrc = path.join(root, 'node_modules', 'three', 'examples', 'jsm', 'libs', 'draco', 'gltf');
for (const file of ['draco_decoder.js', 'draco_decoder.wasm', 'draco_wasm_wrapper.js']) {
  const src = path.join(dracoSrc, file);
  const dst = path.join(dracoDest, file);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing Draco source file: ${src}`);
  }
  fs.copyFileSync(src, dst);
}
console.log('[FETCH] Copied local Draco decoder files to client/public/draco/gltf/');

// 2. Download curated GLB vehicle & map models
const DOWNLOADS = [
  // Vehicles
  {
    url: 'https://raw.githubusercontent.com/mrdoob/three.js/dev/examples/models/gltf/ferrari.glb',
    dest: path.join(modelsDest, 'ferrari.glb')
  },
  {
    url: 'https://raw.githubusercontent.com/pmndrs/racing-game/main/public/models/chassis-draco.glb',
    dest: path.join(modelsDest, 'chassis-draco.glb')
  },
  {
    url: 'https://raw.githubusercontent.com/pmndrs/racing-game/main/public/models/wheel-draco.glb',
    dest: path.join(modelsDest, 'wheel-draco.glb')
  },
  // Kenney Starter-Kit-Racing (CC0)
  {
    url: 'https://raw.githubusercontent.com/KenneyNL/Starter-Kit-Racing/main/models/decoration-tents.glb',
    dest: path.join(envDest, 'decoration-tents.glb')
  },
  {
    url: 'https://raw.githubusercontent.com/KenneyNL/Starter-Kit-Racing/main/models/decoration-forest.glb',
    dest: path.join(envDest, 'decoration-forest.glb')
  },
  {
    url: 'https://raw.githubusercontent.com/KenneyNL/Starter-Kit-Racing/main/models/track-finish.glb',
    dest: path.join(envDest, 'track-finish.glb')
  },
  // Kenney Starter-Kit-City-Builder (CC0)
  {
    url: 'https://raw.githubusercontent.com/KenneyNL/Starter-Kit-City-Builder/main/models/building-small-a.glb',
    dest: path.join(envDest, 'building-small-a.glb')
  },
  {
    url: 'https://raw.githubusercontent.com/KenneyNL/Starter-Kit-City-Builder/main/models/building-small-b.glb',
    dest: path.join(envDest, 'building-small-b.glb')
  },
  {
    url: 'https://raw.githubusercontent.com/KenneyNL/Starter-Kit-City-Builder/main/models/building-small-c.glb',
    dest: path.join(envDest, 'building-small-c.glb')
  },
  {
    url: 'https://raw.githubusercontent.com/KenneyNL/Starter-Kit-City-Builder/main/models/building-small-d.glb',
    dest: path.join(envDest, 'building-small-d.glb')
  },
  {
    url: 'https://raw.githubusercontent.com/KenneyNL/Starter-Kit-City-Builder/main/models/building-garage.glb',
    dest: path.join(envDest, 'building-garage.glb')
  },
  {
    url: 'https://raw.githubusercontent.com/KenneyNL/Starter-Kit-City-Builder/main/models/grass-trees-tall.glb',
    dest: path.join(envDest, 'grass-trees-tall.glb')
  },
  {
    url: 'https://raw.githubusercontent.com/KenneyNL/Starter-Kit-City-Builder/main/models/grass-trees.glb',
    dest: path.join(envDest, 'grass-trees.glb')
  },
  // kayquer/kit-cidade-lowpoly (CC0)
  {
    url: 'https://raw.githubusercontent.com/kayquer/kit-cidade-lowpoly/main/models/comercial/hotel.glb',
    dest: path.join(envDest, 'hotel.glb')
  },
  {
    url: 'https://raw.githubusercontent.com/kayquer/kit-cidade-lowpoly/main/models/comercial/escritorio.glb',
    dest: path.join(envDest, 'office-tower.glb')
  },
  {
    url: 'https://raw.githubusercontent.com/kayquer/kit-cidade-lowpoly/main/models/comercial/shopping.glb',
    dest: path.join(envDest, 'shopping.glb')
  },
  {
    url: 'https://raw.githubusercontent.com/kayquer/kit-cidade-lowpoly/main/models/energia/parque_eolico.glb',
    dest: path.join(envDest, 'wind-turbine.glb')
  },
  {
    url: 'https://raw.githubusercontent.com/kayquer/kit-cidade-lowpoly/main/models/beira_rio/barco_pesca.glb',
    dest: path.join(envDest, 'harbor-boat.glb')
  },
  {
    url: 'https://raw.githubusercontent.com/kayquer/kit-cidade-lowpoly/main/models/vegetacao/araucaria.glb',
    dest: path.join(envDest, 'alpine-pine.glb')
  }
];

function assertGlbMagic(buf, label) {
  if (buf.length < 3072) {
    throw new Error(`${label}: file too small (${buf.length} bytes)`);
  }
  const magic = buf.subarray(0, 4).toString('ascii');
  if (magic !== 'glTF') {
    throw new Error(`${label}: invalid GLB magic "${magic}"`);
  }
}

for (const item of DOWNLOADS) {
  const res = await fetch(item.url);
  if (!res.ok) {
    throw new Error(`Failed ${item.url}: HTTP ${res.status}`);
  }
  const ab = await res.arrayBuffer();
  const buf = Buffer.from(ab);
  assertGlbMagic(buf, path.basename(item.dest));
  fs.writeFileSync(item.dest, buf);
  console.log(`[FETCH] ${path.relative(publicDir, item.dest)} (${Math.round(buf.length / 1024)} KB)`);
}

// Download Kenney shared colormap texture referenced by Starter-Kit GLBs
{
  const texUrl = 'https://raw.githubusercontent.com/KenneyNL/Starter-Kit-City-Builder/main/models/Textures/colormap.png';
  const texRes = await fetch(texUrl);
  if (!texRes.ok) throw new Error(`Failed ${texUrl}: HTTP ${texRes.status}`);
  const texBuf = Buffer.from(await texRes.arrayBuffer());
  if (texBuf.length < 500) throw new Error(`colormap.png too small (${texBuf.length} bytes)`);
  const texOut = path.join(envTexDest, 'colormap.png');
  fs.writeFileSync(texOut, texBuf);
  console.log(`[FETCH] ${path.relative(publicDir, texOut)} (${Math.round(texBuf.length / 1024)} KB)`);
}

// 3. Inspect ferrari.glb & sample env GLB JSON headers
function inspectGlbJson(filePath) {
  const buf = fs.readFileSync(filePath);
  const chunk0Len = buf.readUInt32LE(12);
  const jsonText = buf.subarray(20, 20 + chunk0Len).toString('utf8');
  return JSON.parse(jsonText);
}

const ferrariJson = inspectGlbJson(path.join(modelsDest, 'ferrari.glb'));
console.log('\n[INSPECT ferrari.glb] nodes:', (ferrariJson.nodes || []).map((n) => n.name));
console.log('[INSPECT ferrari.glb] materials:', (ferrariJson.materials || []).map((m) => m.name));

const chassisJson = inspectGlbJson(path.join(modelsDest, 'chassis-draco.glb'));
console.log('[INSPECT chassis-draco.glb] nodes:', (chassisJson.nodes || []).map((n) => n.name));

const hotelJson = inspectGlbJson(path.join(envDest, 'hotel.glb'));
console.log('[INSPECT hotel.glb] meshes:', (hotelJson.meshes || []).length, 'materials:', (hotelJson.materials || []).map((m) => m.name));
