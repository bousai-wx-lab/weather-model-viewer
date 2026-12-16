import { pointElevation, profileGround } from '../archive.js';
import { installReader } from './prepare-frames.mjs';
import { readFileSync } from 'node:fs';

installReader();
const [key, run] = process.argv.slice(2);
const elevation = Float32Array.from(await pointElevation(key));
process.stdout.write(Buffer.from(elevation.buffer));
if (run && key === 'ecmwf') {
  const cells = JSON.parse(readFileSync(0, 'utf8'));
  if (!Array.isArray(cells) || !cells.every(i => Number.isInteger(i) && i >= 0 && i < elevation.length)) {
    throw new Error('Invalid ground selection');
  }
  const fields = await profileGround(run, cells);
  process.stdout.write(Buffer.from(fields.buffer));
}
