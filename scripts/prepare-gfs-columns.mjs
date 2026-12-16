// Emit only the requested native upper-air frames into the build directory.
// The publisher extracts the selected grid cells and never serves these files.
import { writeFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { endianness } from 'node:os';
import { installReader } from './prepare-frames.mjs';
import { regionalGfsColumn } from '../archive.js';

const [directory, run, leads] = process.argv.slice(2);
if (!directory || !/^\d{4}-\d\d-\d\dT(00|06|12|18):00Z$/.test(run) || !Number.isFinite(Date.parse(run)) ||
    !/^\d{1,3}(,\d{1,3}){0,128}$/.test(leads)) throw new Error('Invalid GFS request');
const hours = leads.split(',').map(Number);
if (hours.some(hour => hour > 384 || hour % 3) || new Set(hours).size !== hours.length) throw new Error('Invalid GFS hours');

installReader(directory);
const transport = globalThis.fetch;
const waiting = [];
let active = 0, requests = 0, bytes = 0;
globalThis.fetch = async (input, options) => {
  if (new URL(input).protocol === 'file:') return transport(input, options);
  if (active < 16) active++;
  else await new Promise(resolve => waiting.push(resolve));
  try {
    for (let attempt = 0; ; attempt++) {
      options?.signal?.throwIfAborted();
      try {
        requests++;
        const response = await transport(input, options);
        if (options?.method !== 'HEAD') bytes += Number(response.headers.get('content-length') || 0);
        if (response.status < 500 || attempt >= 2) return response;
        await response.body?.cancel();
      } catch (error) {
        if (attempt >= 2 || options?.signal?.aborted) throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 300 * (attempt + 1)));
    }
  } finally {
    if (waiting.length) waiting.shift()();
    else active--;
  }
};

let next = 0, failed = 0, ready = 0;
async function build() {
  while (next < hours.length && failed < 4) {
    const hour = hours[next++];
    const path = join(directory, 'gfs-' + hour + '.bin');
    try {
      const values = await regionalGfsColumn(run, hour);
      const buffer = Buffer.from(values.buffer);
      if (endianness() === 'BE') buffer.swap16();
      await writeFile(path + '.next', buffer);
      await rename(path + '.next', path);
      ready++;
    } catch {
      await rm(path + '.next', { force: true });
      console.log('GFS profile unavailable at FT', hour);
      failed++;
    }
  }
}
await Promise.all([build(), build()]);
console.log(JSON.stringify({ event: 'gfs-columns', ready, failed, requests, bytes }));
if (ready !== hours.length) process.exitCode = 1;
