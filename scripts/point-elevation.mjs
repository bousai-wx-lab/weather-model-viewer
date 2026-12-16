import { pointElevation } from '../archive.js';
import { installReader } from './prepare-frames.mjs';

installReader();
const values = await pointElevation(process.argv[2]);
process.stdout.write(Buffer.from(Float32Array.from(values).buffer));
