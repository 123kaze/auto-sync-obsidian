import {
  copyFile,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import type { UpdateFs } from './types';

export const nodeUpdateFs: UpdateFs = {
  async mkdir(target, options) {
    await mkdir(target, { recursive: options?.recursive ?? false });
  },
  async writeFile(target, data) {
    await writeFile(target, data);
  },
  async readFile(target) {
    const buffer = await readFile(target);
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  },
  async copyFile(source, destination) {
    await copyFile(source, destination);
  },
  async rename(oldPath, newPath) {
    await rename(oldPath, newPath);
  },
  async unlink(target) {
    await unlink(target);
  },
  async stat(target) {
    const info = await stat(target);
    return { isFile: () => info.isFile() };
  },
  async rm(target, options) {
    await rm(target, { recursive: options?.recursive ?? false, force: options?.force ?? false });
  },
};
