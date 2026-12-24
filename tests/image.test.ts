import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  captureClipboardImage,
  getImageMimeType,
  isImageFile,
  loadImagePayload,
} from '../src/image.js';

const sampleBase64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

describe('image helpers', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iubcli-image-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('detects image extensions and MIME types', () => {
    expect(isImageFile('test.png')).toBe(true);
    expect(isImageFile('test.jpg')).toBe(true);
    expect(isImageFile('test.txt')).toBe(false);
    expect(getImageMimeType('test.png')).toBe('image/png');
    expect(getImageMimeType('test.jpg')).toBe('image/jpeg');
  });

  it('loads a valid image payload', () => {
    const testImgPath = path.join(tmpDir, 'sample.png');
    fs.writeFileSync(testImgPath, Buffer.from(sampleBase64, 'base64'));

    const payload = loadImagePayload(testImgPath);

    expect(payload).not.toBeNull();
    expect(payload?.mimeType).toBe('image/png');
    expect(payload?.size).toBeGreaterThan(0);
    expect(payload?.base64).toBe(sampleBase64);
  });

  it('rejects disguised non-image files', () => {
    const fakeImgPath = path.join(tmpDir, 'not-image.png');
    fs.writeFileSync(fakeImgPath, '{"apiKey":"should-not-leak"}', 'utf8');

    expect(loadImagePayload(fakeImgPath)).toBeNull();
  });

  it('captures clipboard without throwing', () => {
    const clipResult = captureClipboardImage(tmpDir);
    expect(clipResult === null || typeof clipResult === 'string').toBe(true);
  });
});
