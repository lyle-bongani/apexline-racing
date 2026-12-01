import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const outDir = path.join(root, 'dist-vercel');
const clientDist = path.join(root, 'client', 'dist');
const controllerDist = path.join(root, 'controller', 'dist');

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
fs.cpSync(clientDist, outDir, { recursive: true });

const ctrlOut = path.join(outDir, 'controller');
fs.mkdirSync(ctrlOut, { recursive: true });
fs.cpSync(controllerDist, ctrlOut, { recursive: true });

console.log('[ASSEMBLE-VERCEL] Output ready at dist-vercel/');
