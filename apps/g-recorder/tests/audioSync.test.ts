import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { pcmStreamHeader, timestampedPcmChunk } from '../app/main/audio/TimestampedPcm'
import { buildCaptureArgs, buildConcatCopyArgs, buildSegmentOutputArgs } from '../app/main/ffmpeg/commands'
import { DEFAULT_SETTINGS } from '../app/main/settings/defaults'

const ffmpeg = process.env.G_RECORDER_TEST_FFMPEG ??
  join(process.env.APPDATA ?? '', 'g-recorder', 'bin', 'ffmpeg.exe')

describe.skipIf(!existsSync(ffmpeg))('timestamped PCM through FFmpeg', () => {
  it.each([[48_000, 2, false], [44_100, 1, false], [48_000, 2, true]] as const)(
    'keeps sound aligned after buffering and a missing chunk (%i Hz, %i channels, replay: %s)',
    (sampleRate, channels, replay) => {
      const dir = mkdtempSync(join(tmpdir(), 'g-recorder-sync-'))
      try {
        const epoch = 1_790_000_000_000
        const chunks = [pcmStreamHeader(sampleRate, channels)]
        // Audio opens 700 ms before video. A 400 ms delivery gap later on
        // must remain silence instead of shifting every subsequent sound.
        for (let ms = -700; ms < 5000; ms += 10) {
          if (ms >= 2000 && ms < 2400) continue
          const pcm = Buffer.alloc((sampleRate / 100) * channels * 2)
          for (let frame = 0; frame < sampleRate / 100; frame++) {
            const time = ms / 1000 + frame / sampleRate
            const tone = (time >= 1 && time < 1.15) || (time >= 4 && time < 4.15)
            const sample = tone ? Math.round(Math.sin(time * 1200 * 2 * Math.PI) * 16000) : 0
            for (let channel = 0; channel < channels; channel++) {
              pcm.writeInt16LE(sample, (frame * channels + channel) * 2)
            }
          }
          chunks.push(timestampedPcmChunk(pcm, epoch + ms))
        }

        const args = buildCaptureArgs({
          settings: DEFAULT_SETTINGS, encoder: 'x264', useDdagrab: false,
          useD3d11Direct: false, useCudaZeroCopy: false, systemAudioDevice: null,
          systemAudioPipe: { sampleRate, channels, codec: 's16le' }, micDevice: null,
          encoderThreads: 2,
        })
        // Substitute a deterministic video source with the same epoch clock.
        const videoEnd = args.indexOf('-i') + 2
        args.splice(0, videoEnd,
          '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
          `color=black:s=160x90:r=60,setpts=PTS+${epoch / 1000}/TB`,
        )
        const file = join(dir, 'sync.mp4')
        const list = join(dir, 'segments.csv')
        const output = replay
          ? buildSegmentOutputArgs(2, join(dir, 'segment_%03d.mp4'), list)
          : [file]
        // Offline generation needs numbered names, rather than wall-clock
        // names (all segments are generated within the same second).
        if (replay) output[output.indexOf('-strftime') + 1] = '0'
        const encoded = spawnSync(ffmpeg, [...args, '-t', '5', '-y', ...output], {
          input: Buffer.concat(chunks), windowsHide: true, timeout: 15_000,
        })
        expect(encoded.error).toBeUndefined()
        expect(encoded.status, encoded.stderr?.toString()).toBe(0)
        if (replay) {
          const concat = join(dir, 'concat.txt')
          const files = readFileSync(list, 'utf8').trim().split('\n')
            .map(line => `file '${line.split(',')[0].replace(/\\/g, '/')}'`)
          writeFileSync(concat, files.join('\n'))
          const joined = spawnSync(ffmpeg, buildConcatCopyArgs(concat, file), {
            windowsHide: true, timeout: 15_000,
          })
          expect(joined.status, joined.stderr?.toString()).toBe(0)
        }
        const decoded = spawnSync(ffmpeg, [
          '-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '48000', '-f', 's16le', 'pipe:1',
        ], { windowsHide: true, timeout: 15_000, maxBuffer: 2_000_000 })
        expect(decoded.status, decoded.stderr?.toString()).toBe(0)
        const onsets: number[] = []
        let active = false
        for (let offset = 0; offset + 960 <= decoded.stdout.length; offset += 960) {
          let energy = 0
          for (let i = 0; i < 960; i += 2) {
            energy += (decoded.stdout.readInt16LE(offset + i) / 32768) ** 2
          }
          const tone = Math.sqrt(energy / 480) > 0.1
          if (tone && !active) onsets.push(offset / 96000)
          active = tone
        }
        expect(onsets).toHaveLength(2)
        expect(Math.abs(onsets[0] - 1)).toBeLessThan(0.03)
        expect(Math.abs(onsets[1] - 4)).toBeLessThan(0.03)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )
})
