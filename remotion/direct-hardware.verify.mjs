import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { renderDirectHardware } from './direct-hardware.mjs';
const require = createRequire(import.meta.url);
const ffmpeg = require('ffmpeg-static');
const ffprobe = require('@ffprobe-installer/ffprobe').path;
const run = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), 'openchatcut-direct-hardware-'));
const binaries = join(root, 'binaries');
const executable = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
const input = join(root, 'hardware.mp4');
const output = join(root, 'final.mp4');
try {
  await mkdir(binaries);
  await copyFile(ffmpeg, join(binaries, executable));
  for (const [codec, encoder, name, tag] of [['h264', 'libx264', 'h264', 'avc1'], ['h265', 'libx265', 'hevc', 'hvc1'], ['av1', 'libaom-av1', 'av1', 'av01']]) {
    await run(ffmpeg, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=24:d=0.25',
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
      '-t', '0.25', '-c:v', encoder, '-c:a', 'libmp3lame', '-y', input,
    ]);
    let renderOptions;
    const result = await renderDirectHardware({
      render: async (options) => {
        renderOptions = options;
        await copyFile(input, options.outputLocation);
        return 'rendered';
      },
      options: { outputLocation: output, codec },
      binariesDirectory: binaries,
    });
    assert.equal(result, 'rendered');
    assert.equal(renderOptions.audioCodec, 'mp3');
    assert.equal(renderOptions.codec, 'h264', 'the only Remotion MP4 codec that accepts MP3 audio');
    assert.equal(renderOptions.binariesDirectory, binaries);
    const { stdout } = await run(ffprobe, [
      '-v', 'error', '-show_entries', 'stream=codec_name,codec_type,codec_tag_string', '-of', 'json', output,
    ]);
    const streams = JSON.parse(stdout).streams;
    assert.ok(streams.some((stream) => stream.codec_type === 'video' && stream.codec_name === name && stream.codec_tag_string === tag));
    assert.ok(streams.some((stream) => stream.codec_type === 'audio' && stream.codec_name === 'aac'));
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
console.log('direct hardware AAC finalization verification passed');
