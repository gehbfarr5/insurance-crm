import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { FAMILY_CARD_MAX_BYTES, FAMILY_CARD_MAX_SIDE } from '@insurance-crm/shared';
import { FamilyCardOcrError } from './family-card-semantic.js';

const header = 'data:image/jpeg;base64,';
export const MAX_IMAGE_STRING = header.length + 4 * Math.ceil(FAMILY_CARD_MAX_BYTES / 3);

// The web client encodes a single JPEG canvas. Check its frame before invoking
// the existing image decoder, disallowing embedded EXIF, comments and trailers.
export function cardImage(image: string): Buffer | null {
  if (!image.startsWith(header) || image.length > MAX_IMAGE_STRING) return null;
  const raw = image.slice(header.length);
  const bytes = Buffer.from(raw, 'base64');
  if (bytes.length < 32 || bytes.length > FAMILY_CARD_MAX_BYTES || bytes.toString('base64') !== raw ||
      bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return null;
  let frame = false;
  for (let offset = 2; offset + 4 < bytes.length;) {
    if (bytes[offset] !== 0xff) return null;
    const type = bytes[offset+1];
    const len = bytes.readUInt16BE(offset+2);
    if (len < 2 || offset + 2 + len > bytes.length - 2 || type === 0xfe || type === 0xe1) return null;
    if (type === 0xc0 || type === 0xc2) {
      if (frame || len < 11) return null;
      const h = bytes.readUInt16BE(offset+5), w = bytes.readUInt16BE(offset+7);
      if (Math.min(w,h) < 64 || Math.max(w,h) > FAMILY_CARD_MAX_SIDE) return null;
      frame = true;
    }
    if (type === 0xda) return frame && len >= 8 ? bytes : null;
    offset += 2 + len;
  }
  return null;
}

// Reuse the pinned MUSE/Seoul service contract. CRM never needs its Baidu credentials.
export function seoulOcr(path: string) {
  if (!isAbsolute(path)) return undefined;
  try {
    if (!statSync(path).isFile()) return undefined;
    accessSync(path, constants.X_OK);
  } catch { return undefined; }
  return (image:Buffer) => new Promise<unknown>((resolve,reject) => {
    const fail = () => reject(new FamilyCardOcrError());
    const child = execFile(path, ['--stdin-image'], {
      timeout:120_000, killSignal:'SIGKILL', maxBuffer:2*1024*1024, encoding:'utf8',
      env:{ PATH:process.env.PATH, LANG:'C.UTF-8' },
    }, (error, stdout) => {
      if (error) return fail();
      try { resolve(JSON.parse(stdout)); } catch { fail(); }
    });
    if (!child.stdin) { child.kill(); fail(); return; }
    child.stdin.on('error', () => { child.kill(); fail(); });
    child.stdin.end(image);
  });
}
