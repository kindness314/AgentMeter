// Bun test preload. Production embeds the expected digest in the worker bundle.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { useNative } from '../native';

const dir = resolve(import.meta.dir,'../../../.tmp');
useNative(dir,createHash('sha256').update(readFileSync(resolve(dir,'monitor-native.dll'))).digest('hex'));
