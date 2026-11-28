import { describe, expect, it } from 'vitest'
import {
  buildCaptureArgs,
  buildClipExportArgs,
  buildConcatCopyArgs,
  buildGifExportArgs,
  buildSegmentOutputArgs,
  buildReversedPreviewArgs,
  buildTimelineExportArgs,
  buildVideoEncodeArgs,
} from '../app/main/ffmpeg/commands'
import type { ClipExportOptions } from '../app/main/ffmpeg/commands'
import { DEFAULT_SETTINGS } from '../app/main/settings/defaults'
import type { AppSettings } from '../app/shared/types'

/** Read the value that follows a flag, e.g. valueAfter(args, '-t') */
function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  return index === -1 ? undefined : args[index + 1]
}

function settings(overrides: Partial<AppSettings> = {}): AppSettings {
  return { ...DEFAULT_SETTINGS, ...overrides }
}

describe('buildVideoEncodeArgs', () => {
  it('uses constant quality by default', () => {
    const args = buildVideoEncodeArgs({ encoder: 'x264', quality: 23 })
    expect(args).toContain('libx264')
    expect(valueAfter(args, '-crf')).toBe('23')
    expect(args).not.toContain('-b:v')
  })

  it('never emits the removed NVENC vbr_hq rate-control mode', () => {
    // Modern FFmpeg only accepts constqp, vbr and cbr; vbr_hq fails outright.
    const args = buildVideoEncodeArgs({ encoder: 'nvenc', quality: 22 })
    expect(args).not.toContain('vbr_hq')
    expect(valueAfter(args, '-rc')).toBe('vbr')
    expect(valueAfter(args, '-cq')).toBe('22')
    expect(valueAfter(args, '-b:v')).toBe('0')
  })

  it('expresses a preset ceiling as a peak cap, not an average target', () => {
    const args = buildVideoEncodeArgs({ encoder: 'x264', quality: 30, maxBitrateKbps: 2500 })
    expect(valueAfter(args, '-crf')).toBe('30')
    expect(valueAfter(args, '-maxrate')).toBe('2500k')
    expect(valueAfter(args, '-bufsize')).toBe('5000k')
    expect(args).not.toContain('-b:v')
  })

  it('switches to average bitrate when a size target is requested', () => {
    const args = buildVideoEncodeArgs({ encoder: 'x264', quality: 30, targetBitrateKbps: 1400 })
    expect(valueAfter(args, '-b:v')).toBe('1400k')
    expect(valueAfter(args, '-maxrate')).toBe('1400k')
    expect(args).not.toContain('-crf')
  })

  it('sets a matching GOP and minimum keyframe interval', () => {
    const args = buildVideoEncodeArgs({ encoder: 'x264', quality: 23, gopSize: 120 })
    expect(valueAfter(args, '-g')).toBe('120')
    expect(valueAfter(args, '-keyint_min')).toBe('120')
  })

  it('covers every encoder without falling back to h264 software by accident', () => {
    expect(buildVideoEncodeArgs({ encoder: 'qsv', quality: 23 })).toContain('h264_qsv')
    expect(buildVideoEncodeArgs({ encoder: 'amf', quality: 23 })).toContain('h264_amf')
    expect(buildVideoEncodeArgs({ encoder: 'nvenc', quality: 23 })).toContain('h264_nvenc')
  })

  it('spends quality on picture by default, since exports run once', () => {
    expect(valueAfter(buildVideoEncodeArgs({ encoder: 'nvenc', quality: 23 }), '-tune')).toBe('hq')
    expect(valueAfter(buildVideoEncodeArgs({ encoder: 'x264', quality: 23 }), '-preset')).toBe(
      'medium',
    )
    expect(valueAfter(buildVideoEncodeArgs({ encoder: 'qsv', quality: 23 }), '-preset')).toBe(
      'medium',
    )
    expect(valueAfter(buildVideoEncodeArgs({ encoder: 'amf', quality: 23 }), '-quality')).toBe(
      'balanced',
    )
  })

  it('spends it on staying out of the way in low-latency mode', () => {
    const nvenc = buildVideoEncodeArgs({ encoder: 'nvenc', quality: 23, lowLatency: true })
    expect(valueAfter(nvenc, '-tune')).toBe('ll')
    expect(valueAfter(nvenc, '-rc-lookahead')).toBe('0')
    expect(valueAfter(nvenc, '-bf')).toBe('0')

    const x264 = buildVideoEncodeArgs({ encoder: 'x264', quality: 23, lowLatency: true })
    expect(valueAfter(x264, '-preset')).toBe('ultrafast')
    expect(valueAfter(x264, '-tune')).toBe('zerolatency')

    expect(
      valueAfter(buildVideoEncodeArgs({ encoder: 'qsv', quality: 23, lowLatency: true }), '-preset'),
    ).toBe('veryfast')
    expect(
      valueAfter(buildVideoEncodeArgs({ encoder: 'amf', quality: 23, lowLatency: true }), '-quality'),
    ).toBe('speed')
  })

  it('caps worker threads for software encoding only', () => {
    expect(valueAfter(buildVideoEncodeArgs({ encoder: 'x264', quality: 23, threads: 4 }), '-threads'))
      .toBe('4')
    // Hardware encoders do the work on the GPU; the flag would only mislead.
    expect(buildVideoEncodeArgs({ encoder: 'nvenc', quality: 23, threads: 4 })).not.toContain(
      '-threads',
    )
  })
})

describe('buildCaptureArgs', () => {
  const base = {
    settings: settings(),
    encoder: 'x264' as const,
    useDdagrab: true,
    useD3d11Direct: false,
    useCudaZeroCopy: false,
    systemAudioDevice: null,
    systemAudioPipe: null,
    micDevice: null,
  }

  const LOOPBACK = { sampleRate: 48_000, channels: 2, codec: 's16le' }

  it.each([true, false])('uses a shared video clock and constant output rate (DXGI: %s)', (useDdagrab) => {
    const args = buildCaptureArgs({ ...base, useDdagrab, systemAudioPipe: LOOPBACK })
    const videoArgs = args.slice(0, args.indexOf('-i') + 2)
    const pipeArgs = args.slice(args.indexOf('-i') + 2, args.indexOf('pipe:0') + 1)
    expect(valueAfter(videoArgs, '-use_wallclock_as_timestamps')).toBe('1')
    // Restamping audio when it reaches the pipe would reintroduce latency.
    expect(pipeArgs).not.toContain('-use_wallclock_as_timestamps')
    expect(valueAfter(pipeArgs, '-isync')).toBe('0')
    expect(valueAfter(args, '-fps_mode')).toBe('cfr')
    expect(valueAfter(args, '-r')).toBe(String(base.settings.fps))
  })

  describe('system audio over the stdin pipe', () => {
    it.each([1, 2])('reads live PCM promptly without probing (%i channels)', (channels) => {
      const args = buildCaptureArgs({
        ...base, systemAudioPipe: { ...LOOPBACK, channels }, micDevice: 'Microphone',
      })
      const videoEnd = args.indexOf('-i') + 2
      const pipeEnd = args.indexOf('pipe:0') + 1
      const pipeArgs = args.slice(videoEnd, pipeEnd)
      expect(valueAfter(pipeArgs, '-probesize')).toBe('32')
      expect(valueAfter(pipeArgs, '-analyzeduration')).toBe('0')
      // Matroska needs AVIO's small backward seeks to parse its header.
      expect(pipeArgs).not.toContain('-avioflags')
      expect(valueAfter(pipeArgs, '-blocksize')).toBe(String(1024 * channels * 2))
      expect(args.slice(0, videoEnd)).not.toContain('-avioflags')
      expect(args.slice(pipeEnd)).not.toContain('-avioflags')
    })

    it('keeps pipe read options off DirectShow inputs', () => {
      const args = buildCaptureArgs({ ...base, systemAudioDevice: 'Stereo Mix', micDevice: 'Mic' })
      expect(args).not.toContain('-avioflags')
      expect(args).not.toContain('-probesize')
      expect(args).not.toContain('-blocksize')
    })

    it('reads PCM with capture timestamps from the Matroska envelope', () => {
      const args = buildCaptureArgs({ ...base, systemAudioPipe: LOOPBACK })
      expect(valueAfter(args, '-f')).toBeDefined()
      expect(args).toContain('pipe:0')
      expect(args).toContain('matroska')
      expect(valueAfter(args, '-isync')).toBe('0')
      expect(valueAfter(args, '-af')).toBe('aresample=async=1000:first_pts=0')
      expect(args).toContain('-shortest')
      expect(args).toContain('1:a:0')
      expect(args).not.toContain('-an')
    })

    it('mixes loopback with the microphone, loopback first', () => {
      const args = buildCaptureArgs({
        ...base,
        systemAudioPipe: LOOPBACK,
        micDevice: 'Microphone',
      })
      const graph = valueAfter(args, '-filter_complex') ?? ''

      expect(graph).toContain('[async0][async1]amix=inputs=2')
      expect(graph).toContain('[1:a]aresample=async=1000:first_pts=0[async0]')
      expect(graph).toContain('[2:a]aresample=async=1000:first_pts=0[async1]')
      // Input 1 is the pipe, input 2 the microphone — the order the maps assume
      expect(args.indexOf('pipe:0')).toBeLessThan(args.indexOf('audio=Microphone'))
    })

    it('prefers the loopback pipe over a DirectShow device, never both', () => {
      const args = buildCaptureArgs({
        ...base,
        systemAudioPipe: LOOPBACK,
        systemAudioDevice: 'Stereo Mix',
      })
      expect(args).toContain('pipe:0')
      expect(args).not.toContain('audio=Stereo Mix')
      // One system-audio input only, or the maps below it shift by one
      expect(args.filter((a) => a === '-i')).toHaveLength(2)
    })
  })

  describe('the buffer has a bitrate ceiling', () => {
    it('caps the peak, scaled to what is being captured', () => {
      // Constant quality alone let a busy 1440p60 scene run at 37 Mbps, which
      // is 280 MB a minute written and deleted again. The churn is felt as
      // stutter in the game being recorded.
      const args = buildCaptureArgs({
        ...base,
        encoder: 'nvenc',
        settings: settings({ resolution: '1440p', fps: 60 }),
      })

      // 2560x1440 at 60, about a tenth of a bit per pixel.
      expect(valueAfter(args, '-maxrate')).toBe('22118k')
      expect(valueAfter(args, '-bufsize')).toBe('44236k')
    })

    it('gives a smaller capture a smaller budget', () => {
      const args = buildCaptureArgs({
        ...base,
        encoder: 'nvenc',
        settings: settings({ resolution: '720p', fps: 30 }),
      })
      expect(valueAfter(args, '-maxrate')).toBe('2765k')
    })

    it('is still a ceiling, not a target', () => {
      // -b:v would make it an average and spend the whole budget on a still
      // desktop; the buffer must stay quality-driven.
      const args = buildCaptureArgs({ ...base, encoder: 'nvenc' })
      expect(valueAfter(args, '-rc')).toBe('vbr')
      expect(valueAfter(args, '-cq')).toBe('23')
      expect(valueAfter(args, '-b:v')).toBe('0')
    })
  })

  describe('D3D11-direct path', () => {
    it('inserts no video filter at all — a filter would undo the whole point', () => {
      const args = buildCaptureArgs({ ...base, encoder: 'nvenc', useD3d11Direct: true })
      expect(args).not.toContain('-vf')
      expect(args).not.toContain('-filter_complex')
      expect(args).toContain('h264_nvenc')
      // Video still has to be mapped explicitly now that no filter names it
      expect(args).toContain('0:v:0')
    })

    it('still mixes two audio sources without pulling video into the graph', () => {
      const args = buildCaptureArgs({
        ...base,
        encoder: 'nvenc',
        useD3d11Direct: true,
        systemAudioDevice: 'Stereo Mix',
        micDevice: 'Microphone',
      })
      const graph = valueAfter(args, '-filter_complex') ?? ''

      expect(graph).toContain('[async0][async1]amix=inputs=2')
      // The moment [0:v] enters the graph the frames leave the GPU
      expect(graph).not.toContain('[0:v]')
      expect(args).toContain('0:v:0')
      expect(args).toContain('[aout]')
    })

    it('maps a single audio device alongside the unfiltered video', () => {
      const args = buildCaptureArgs({
        ...base,
        encoder: 'nvenc',
        useD3d11Direct: true,
        systemAudioDevice: 'Stereo Mix',
      })
      expect(args).not.toContain('-filter_complex')
      expect(args).toContain('1:a:0')
      expect(args).toContain('0:v:0')
    })
  })

  it('downloads ddagrab frames before a software encoder touches them', () => {
    const filter = valueAfter(buildCaptureArgs(base), '-vf') ?? ''
    expect(filter).toContain('hwdownload')
    expect(filter).toContain('format=bgra')
    expect(filter).toContain('format=yuv420p')
    expect(filter).not.toContain('scale_cuda')
  })

  it('keeps frames on the GPU only when the zero-copy path was probed', () => {
    const filter =
      valueAfter(buildCaptureArgs({ ...base, encoder: 'nvenc', useCudaZeroCopy: true }), '-vf') ?? ''
    expect(filter).toContain('hwmap=derive_device=cuda')
    expect(filter).toContain('scale_cuda')
    expect(filter).not.toContain('hwdownload')
  })

  it('falls back to a system-memory round trip when zero-copy is unavailable', () => {
    const filter =
      valueAfter(buildCaptureArgs({ ...base, encoder: 'nvenc', useCudaZeroCopy: false }), '-vf') ?? ''
    expect(filter).toContain('hwdownload')
    expect(filter).toContain('format=nv12')
    expect(filter).not.toContain('hwmap')
  })

  it('passes the monitor index, frame rate and cursor flag to ddagrab', () => {
    const args = buildCaptureArgs({
      ...base,
      settings: settings({ monitorIndex: 1, fps: 30, captureCursor: false }),
    })
    expect(valueAfter(args, '-i')).toBe('ddagrab=output_idx=1:framerate=30:draw_mouse=0')
  })

  it('uses gdigrab when ddagrab is unavailable', () => {
    const args = buildCaptureArgs({ ...base, useDdagrab: false })
    expect(args).toContain('gdigrab')
    expect(valueAfter(args, '-i')).toBe('desktop')
    expect(valueAfter(args, '-vf')).not.toContain('hwdownload')
  })

  it('skips scaling entirely at source resolution', () => {
    const filter =
      valueAfter(buildCaptureArgs({ ...base, settings: settings({ resolution: 'source' }) }), '-vf') ??
      ''
    expect(filter).not.toContain('scale=')
  })

  it('encodes for low latency — the buffer runs next to a game, not alone', () => {
    const args = buildCaptureArgs({ ...base, encoderThreads: 6 })
    expect(valueAfter(args, '-preset')).toBe('ultrafast')
    expect(valueAfter(args, '-tune')).toBe('zerolatency')
    expect(valueAfter(args, '-threads')).toBe('6')
  })

  it.each([true, false])('bounds video memory separately from audio queues (DXGI: %s)', (useDdagrab) => {
    const args = buildCaptureArgs({
      ...base, useDdagrab, systemAudioPipe: LOOPBACK, micDevice: 'Mic',
    })
    const queues = args.flatMap((arg, i) => arg === '-thread_queue_size' ? [Number(args[i + 1])] : [])
    expect(queues).toEqual([4, 512, 512])
  })

  it('also bounds the DirectShow loopback queue', () => {
    const args = buildCaptureArgs({ ...base, systemAudioDevice: 'Stereo Mix' })
    const queues = args.flatMap((arg, i) => arg === '-thread_queue_size' ? [Number(args[i + 1])] : [])
    expect(queues).toEqual([4, 512])
  })

  it.each([null, 'Mic'])('limits resize workers with NVENC, including mixed audio (%s)', (micDevice) => {
    const args = buildCaptureArgs({
      ...base,
      encoder: 'nvenc',
      settings: settings({ resolution: '1080p' }),
      systemAudioPipe: LOOPBACK,
      micDevice,
    })
    // -threads only caps x264. Both filter graph types need their own limit.
    expect(valueAfter(args, '-filter_threads')).toBe('2')
    expect(valueAfter(args, '-filter_complex_threads')).toBe('2')
    const filter = valueAfter(args, micDevice ? '-filter_complex' : '-vf') ?? ''
    expect(filter).toContain('scale=-2:1080')
  })

  it('defaults to native resolution so a new buffer can use direct GPU capture', () => {
    expect(DEFAULT_SETTINGS.resolution).toBe('source')
    const args = buildCaptureArgs({ ...base, encoder: 'nvenc', useD3d11Direct: true })
    expect(args).not.toContain('-vf')
    expect(args.join(' ')).not.toContain('hwdownload')
  })

  it('asks for a progress stream — the overlay reads its frame rate from it', () => {
    const args = buildCaptureArgs(base)
    expect(valueAfter(args, '-progress')).toBe('pipe:1')
  })

  it('records silence when no audio device is selected', () => {
    const args = buildCaptureArgs(base)
    expect(args).toContain('-an')
    expect(args).not.toContain('-shortest')
    expect(args).not.toContain('dshow')
  })

  it('maps a single audio device without a filter graph', () => {
    const args = buildCaptureArgs({ ...base, systemAudioDevice: 'Stereo Mix (Realtek)' })
    expect(args).toContain('audio=Stereo Mix (Realtek)')
    expect(args).toContain('-map')
    expect(args).toContain('1:a:0')
    expect(args).not.toContain('-filter_complex')
  })

  it('mixes system audio and microphone through a single filter graph', () => {
    const args = buildCaptureArgs({
      ...base,
      systemAudioDevice: 'Stereo Mix',
      micDevice: 'Microphone',
    })
    const graph = valueAfter(args, '-filter_complex') ?? ''

    expect(graph).toContain('[async0][async1]amix=inputs=2')
    expect(graph).toContain('[vout]')
    expect(graph).toContain('[aout]')
    // -vf and -filter_complex cannot both drive the same stream
    expect(args).not.toContain('-vf')
  })
})

describe('buildClipExportArgs with parts', () => {
  const base: ClipExportOptions = {
    clipPath: 'in.mp4',
    outputPath: 'out.mp4',
    inPoint: 0,
    outPoint: 10,
    encoder: 'x264',
    outWidth: 1280,
    outHeight: 720,
    crop: null,
    fps: 0,
    quality: 23,
    maxBitrateKbps: 0,
    audioBitrateKbps: 128,
    speed: 1,
    volume: 1,
    hasAudio: true,
  }

  it('keeps the fast seek path for a single range', () => {
    // -ss before -i skips decoding the discarded head entirely; stitching
    // would throw that away for no gain when nothing is being joined.
    const args = buildClipExportArgs({ ...base, ranges: [{ start: 2, end: 6 }] })
    expect(valueAfter(args, '-ss')).toBe('0.000')
    expect(args).not.toContain('-filter_complex')
  })

  it('stitches several kept pieces into one clip', () => {
    const args = buildClipExportArgs({
      ...base,
      ranges: [
        { start: 1, end: 3 },
        { start: 7, end: 9 },
      ],
    })
    const graph = valueAfter(args, '-filter_complex') ?? ''

    expect(graph).toContain('trim=start=1.000:end=3.000')
    expect(graph).toContain('trim=start=7.000:end=9.000')
    expect(graph).toContain('concat=n=2:v=1:a=0')
    expect(graph).toContain('concat=n=2:v=0:a=1')
    expect(args).toContain('[vout]')
    expect(args).toContain('[aout]')
    // Seeking would fight the trim filters, and -t would cut the join short.
    expect(args).not.toContain('-ss')
    expect(args).not.toContain('-t')
  })

  it('resets each piece to zero, or concat writes a hole where the gap was', () => {
    const graph =
      valueAfter(
        buildClipExportArgs({
          ...base,
          ranges: [
            { start: 1, end: 3 },
            { start: 7, end: 9 },
          ],
        }),
        '-filter_complex',
      ) ?? ''

    // The lookbehind matters: plain `setpts` also matches inside `asetpts`.
    expect(graph.match(/(?<!a)setpts=PTS-STARTPTS/g)).toHaveLength(2)
    expect(graph.match(/asetpts=PTS-STARTPTS/g)).toHaveLength(2)
  })

  it('drops the audio branches entirely when the clip is muted', () => {
    const args = buildClipExportArgs({
      ...base,
      volume: 0,
      ranges: [
        { start: 1, end: 3 },
        { start: 7, end: 9 },
      ],
    })
    expect(args).toContain('-an')
    expect(valueAfter(args, '-filter_complex')).not.toContain('atrim')
  })
})

describe('buildSegmentOutputArgs', () => {
  it('asks FFmpeg for a CSV list so segment timings never have to be guessed', () => {
    const args = buildSegmentOutputArgs(2, 'C:\\cache\\seg_%Y%m%d_%H%M%S.mp4', 'C:\\cache\\list.csv')

    expect(valueAfter(args, '-segment_time')).toBe('2')
    expect(valueAfter(args, '-segment_list_type')).toBe('csv')
    expect(valueAfter(args, '-segment_list')).toBe('C:\\cache\\list.csv')
    // +live flushes each entry as its segment closes
    expect(valueAfter(args, '-segment_list_flags')).toBe('+live')
    expect(args[args.length - 1]).toContain('seg_%Y%m%d_%H%M%S.mp4')
  })
})

describe('buildConcatCopyArgs', () => {
  it('stitches segments without re-encoding', () => {
    const args = buildConcatCopyArgs('list.txt', 'out.mp4')
    expect(valueAfter(args, '-f')).toBe('concat')
    expect(valueAfter(args, '-c')).toBe('copy')
    expect(args).toContain('+faststart')
  })
})

describe('buildClipExportArgs', () => {
  const base: ClipExportOptions = {
    clipPath: 'in.mp4',
    outputPath: 'out.mp4',
    inPoint: 1,
    outPoint: 5,
    encoder: 'x264',
    outWidth: 1280,
    outHeight: 720,
    crop: null,
    fps: 30,
    quality: 30,
    maxBitrateKbps: 2500,
    audioBitrateKbps: 96,
    speed: 1,
    volume: 1,
    hasAudio: true,
  }

  it('seeks before the input so long replays do not decode from the start', () => {
    const args = buildClipExportArgs(base)
    expect(args.indexOf('-ss')).toBeLessThan(args.indexOf('-i'))
    expect(args).toContain('-accurate_seek')
    expect(valueAfter(args, '-ss')).toBe('1.000')
  })

  it('limits output to the selection length at normal speed', () => {
    expect(valueAfter(buildClipExportArgs(base), '-t')).toBe('4.000')
  })

  it('scales -t by speed, because -t caps the output timeline', () => {
    // 4s of source at 2x is 2s of output; passing 4 here would export the
    // entire remaining clip instead of the selection.
    expect(valueAfter(buildClipExportArgs({ ...base, speed: 2 }), '-t')).toBe('2.000')
    expect(valueAfter(buildClipExportArgs({ ...base, speed: 0.5 }), '-t')).toBe('8.000')
  })

  it('retimes before resampling so the preset frame rate is what lands', () => {
    const filter = valueAfter(buildClipExportArgs({ ...base, speed: 2 }), '-vf') ?? ''
    expect(filter).toContain('setpts=0.500000*PTS')
    expect(filter.indexOf('setpts')).toBeLessThan(filter.indexOf('fps='))
  })

  it('applies a centre crop before scaling', () => {
    const filter =
      valueAfter(
        buildClipExportArgs({ ...base, crop: { width: 608, height: 1080, x: 656, y: 0 } }),
        '-vf',
      ) ?? ''
    expect(filter.startsWith('crop=608:1080:656:0')).toBe(true)
    expect(filter.indexOf('crop=')).toBeLessThan(filter.indexOf('scale='))
  })

  it('chains atempo so speeds outside its 0.5–2.0 range still work', () => {
    const filter = valueAfter(buildClipExportArgs({ ...base, speed: 4 }), '-af') ?? ''
    expect(filter).toBe('atempo=2.0,atempo=2.0')
  })

  it('leaves audio untouched at normal speed and full volume', () => {
    expect(valueAfter(buildClipExportArgs(base), '-af')).toBe('anull')
  })

  it('drops the audio track when volume is zero', () => {
    const args = buildClipExportArgs({ ...base, volume: 0 })
    expect(args).toContain('-an')
    expect(args).not.toContain('-af')
  })

  it('omits audio for a source that has none', () => {
    expect(buildClipExportArgs({ ...base, hasAudio: false })).toContain('-an')
  })

  it('emits machine-readable progress and suppresses the stderr bar', () => {
    const args = buildClipExportArgs(base)
    expect(valueAfter(args, '-progress')).toBe('pipe:1')
    expect(args).toContain('-nostats')
  })
})

describe('buildGifExportArgs', () => {
  const base = {
    clipPath: 'in.mp4',
    outputPath: 'out.gif',
    inPoint: 0,
    outPoint: 4,
    outWidth: 640,
    outHeight: 360,
    crop: null,
    fps: 12,
    speed: 1,
  }

  it('generates and applies a palette in one pass', () => {
    const graph = valueAfter(buildGifExportArgs(base), '-filter_complex') ?? ''
    expect(graph).toContain('palettegen')
    expect(graph).toContain('paletteuse')
    expect(graph).toContain('split[a][b]')
  })

  it('loops forever', () => {
    expect(valueAfter(buildGifExportArgs(base), '-loop')).toBe('0')
  })

  it('applies the same speed-aware output duration as video export', () => {
    expect(valueAfter(buildGifExportArgs({ ...base, speed: 2 }), '-t')).toBe('2.000')
  })
})

describe('buildTimelineExportArgs across several sources', () => {
  const base = {
    clipPath: 'A.mp4',
    outputPath: 'out.mp4',
    inPoint: 0,
    outPoint: 10,
    encoder: 'x264' as const,
    outWidth: 1920,
    outHeight: 1080,
    crop: null,
    fps: 60,
    quality: 22,
    maxBitrateKbps: 12000,
    audioBitrateKbps: 160,
    speed: 1,
    volume: 1,
    hasAudio: true,
    targetBitrateKbps: undefined,
  }

  const twoClips = {
    ...base,
    sources: ['A.mp4', 'B.mp4'],
    video: [
      { input: 0, start: 0, sourceIn: 1, sourceOut: 4 },
      { input: 1, start: 3, sourceIn: 0, sourceOut: 2 },
    ],
    audio: [
      { input: 0, start: 0, sourceIn: 1, sourceOut: 4 },
      { input: 1, start: 3, sourceIn: 0, sourceOut: 2 },
    ],
    duration: 5,
  }

  it('passes every source as its own input, in order', () => {
    const args = buildTimelineExportArgs(twoClips)
    const inputs = args.filter((arg, index) => args[index - 1] === '-i')
    expect(inputs).toEqual(['A.mp4', 'B.mp4'])
  })

  it('normalises each branch so concat will accept it', () => {
    // concat refuses branches that disagree on size, rate, aspect or pixel
    // format, and two files rarely agree on the last one.
    const graph = buildTimelineExportArgs(twoClips)[
      buildTimelineExportArgs(twoClips).indexOf('-filter_complex') + 1
    ]

    expect(graph.match(/format=yuv420p/g)).toHaveLength(2)
    expect(graph.match(/aformat=sample_rates=48000:channel_layouts=stereo/g)).toHaveLength(2)
    expect(graph).toContain('concat=n=2:v=1:a=0')
    expect(graph).toContain('concat=n=2:v=0:a=1')
  })

  it('fills a gap between two clips with black and silence', () => {
    const gapped = {
      ...twoClips,
      video: [
        { input: 0, start: 0, sourceIn: 0, sourceOut: 2 },
        { input: 1, start: 5, sourceIn: 0, sourceOut: 2 },
      ],
      audio: [
        { input: 0, start: 0, sourceIn: 0, sourceOut: 2 },
        { input: 1, start: 5, sourceIn: 0, sourceOut: 2 },
      ],
      duration: 7,
    }

    const args = buildTimelineExportArgs(gapped)
    const graph = args[args.indexOf('-filter_complex') + 1]

    expect(graph).toContain('color=c=black:s=1920x1080:r=60:d=3.000')
    expect(graph).toContain('anullsrc=r=48000:cl=stereo:d=3.000')
    // Three branches on each lane: clip, filler, clip.
    expect(graph).toContain('concat=n=3:v=1:a=0')
    expect(graph).toContain('concat=n=3:v=0:a=1')
  })

  it('builds every branch at the rate it was given', () => {
    // 0 would mean "leave the source alone", which a filter graph cannot do:
    // concat needs one rate for all branches. The caller resolves it, and a
    // default of 30 here quietly halved a 60 fps export.
    const graph = (() => {
      const args = buildTimelineExportArgs({ ...twoClips, fps: 60 })
      return args[args.indexOf('-filter_complex') + 1]
    })()

    expect(graph.match(/fps=60/g)).toHaveLength(2)
    expect(graph).not.toContain('fps=30')
  })

  it('applies each clip its own gain, before the branches are joined', () => {
    // After the concat there is one stream and no way to tell the clips apart
    // again, so a per-clip level has to be set on its own branch.
    const args = buildTimelineExportArgs({
      ...twoClips,
      audio: [
        { input: 0, start: 0, sourceIn: 1, sourceOut: 4, gain: 1.5 },
        { input: 1, start: 3, sourceIn: 0, sourceOut: 2 },
      ],
    })
    const graph = args[args.indexOf('-filter_complex') + 1]

    expect(graph).toContain('volume=1.500')
    // The untouched clip gets no filter at all rather than volume=1.
    expect(graph.match(/volume=/g)).toHaveLength(1)
  })

  it('drops the audio graph entirely when the lane is empty', () => {
    const args = buildTimelineExportArgs({ ...twoClips, audio: [] })
    expect(args).toContain('-an')
    expect(args[args.indexOf('-filter_complex') + 1]).not.toContain('atrim')
  })
})


describe('export encoding is not capture encoding', () => {
  it('gives an export the tools that make a file small', () => {
    // B-frames, lookahead and adaptive quantisation are the whole difference
    // between a file worth its bitrate and one at three times it.
    const args = buildVideoEncodeArgs({ encoder: 'nvenc', quality: 23 })

    expect(valueAfter(args, '-bf')).toBe('3')
    expect(valueAfter(args, '-rc-lookahead')).toBe('20')
    expect(valueAfter(args, '-spatial-aq')).toBe('1')
    expect(valueAfter(args, '-preset')).toBe('p6')
  })

  it('keeps every one of them away from the capture', () => {
    // They all hold frames on the GPU the game is trying to use.
    const args = buildVideoEncodeArgs({ encoder: 'nvenc', quality: 23, lowLatency: true })

    expect(valueAfter(args, '-bf')).toBe('0')
    expect(valueAfter(args, '-rc-lookahead')).toBe('0')
    expect(args).not.toContain('-spatial-aq')
    expect(valueAfter(args, '-tune')).toBe('ll')
  })

  it('trades export time for size when asked', () => {
    expect(
      valueAfter(buildVideoEncodeArgs({ encoder: 'nvenc', quality: 23, effort: 'fast' }), '-preset'),
    ).toBe('p4')
    expect(
      valueAfter(
        buildVideoEncodeArgs({ encoder: 'nvenc', quality: 23, effort: 'small' }),
        '-preset',
      ),
    ).toBe('p7')
    expect(
      valueAfter(buildVideoEncodeArgs({ encoder: 'x264', quality: 23, effort: 'small' }), '-preset'),
    ).toBe('slow')
  })

  it('adds a second pass only when it has a size to hit', () => {
    const targeted = buildVideoEncodeArgs({
      encoder: 'nvenc',
      quality: 23,
      targetBitrateKbps: 4000,
    })
    expect(valueAfter(targeted, '-multipass')).toBe('qres')
    expect(buildVideoEncodeArgs({ encoder: 'nvenc', quality: 23 })).not.toContain('-multipass')
  })

  it('never leaves a B-frame in a capture that asked for none', () => {
    const capture = buildVideoEncodeArgs({ encoder: 'nvenc', quality: 23, lowLatency: true })
    expect(capture).not.toContain('-multipass')
  })
})

describe('a clip the timeline says runs backwards', () => {
  const base = {
    clipPath: 'A.mp4',
    outputPath: 'out.mp4',
    inPoint: 0,
    outPoint: 6,
    encoder: 'x264' as const,
    outWidth: 1920,
    outHeight: 1080,
    crop: null,
    fps: 60,
    quality: 22,
    maxBitrateKbps: 12000,
    audioBitrateKbps: 160,
    speed: 1,
    volume: 1,
    hasAudio: true,
    targetBitrateKbps: undefined,
    sources: ['A.mp4', 'B.mp4'],
    duration: 6,
  }

  const mixed = {
    ...base,
    video: [
      { input: 0, start: 0, sourceIn: 0, sourceOut: 3, reversed: true },
      { input: 1, start: 3, sourceIn: 0, sourceOut: 3 },
    ],
    audio: [
      { input: 0, start: 0, sourceIn: 0, sourceOut: 3, reversed: true },
      { input: 1, start: 3, sourceIn: 0, sourceOut: 3 },
    ],
  }

  const graphOf = (options: typeof mixed): string => {
    const args = buildTimelineExportArgs(options)
    return args[args.indexOf('-filter_complex') + 1] ?? ''
  }

  it('turns that branch round, and only that branch', () => {
    const graph = graphOf(mixed)
    expect(graph.match(/,reverse,/g)).toHaveLength(1)
    expect(graph.match(/areverse,/g)).toHaveLength(1)
  })

  it('reverses last, once the frames are the size the output wants', () => {
    // `reverse` holds every frame it is given until the piece ends. Fed the
    // source's own pixels it would buffer several times the memory for the
    // same result.
    const graph = graphOf(mixed)
    const branch = graph.split(';')[0] ?? ''

    expect(branch.indexOf('scale=')).toBeLessThan(branch.indexOf(',reverse,'))
    expect(branch.indexOf('fps=')).toBeLessThan(branch.indexOf(',reverse,'))
  })

  it('restamps after reversing, or concat writes a hole', () => {
    const branch = graphOf(mixed).split(';')[0] ?? ''
    expect(branch).toContain('reverse,setpts=PTS-STARTPTS')
  })

  it('leaves a forwards timeline exactly as it was', () => {
    const forwards = {
      ...mixed,
      video: mixed.video.map(({ reversed: _reversed, ...item }) => item),
      audio: mixed.audio.map(({ reversed: _reversed, ...item }) => item),
    }

    expect(graphOf(forwards)).not.toContain('reverse')
  })
})

describe('the reversed copy the preview plays', () => {
  const base = {
    clipPath: 'A.mp4',
    sourceIn: 2,
    sourceOut: 6,
    hasAudio: true,
    outputPath: 'rev.mp4',
  }

  it('seeks to the window instead of decoding the file up to it', () => {
    // Trimming alone made a five-second preview two minutes in decode the whole
    // two minutes first.
    const args = buildReversedPreviewArgs(base)
    expect(valueAfter(args, '-ss')).toBe('2.000')
    expect(args.indexOf('-ss')).toBeLessThan(args.indexOf('-i'))
  })

  it('still trims, because seeking alone rounds the window out by a frame', () => {
    const graph = valueAfter(buildReversedPreviewArgs(base), '-filter_complex') ?? ''
    const branch = graph.split(';')[0] ?? ''

    // Rebased: the input seek has already moved the start to zero.
    expect(branch).toContain('trim=start=0:end=4.000')
    expect(branch.indexOf('trim=')).toBeLessThan(branch.indexOf('reverse'))
  })

  it('scales down before reversing, never up', () => {
    const graph = valueAfter(buildReversedPreviewArgs(base), '-filter_complex') ?? ''
    const branch = graph.split(';')[0] ?? ''

    expect(branch).toContain("scale=-2:'min(720,ih)'")
    expect(branch.indexOf('scale=')).toBeLessThan(branch.indexOf(',reverse'))
  })

  it('encodes on the CPU, so the buffer keeps the hardware encoder', () => {
    // A preview must never be the reason a recording drops frames.
    const args = buildReversedPreviewArgs(base)
    expect(valueAfter(args, '-c:v')).toBe('libx264')
    expect(args).not.toContain('h264_nvenc')
  })

  it('turns the sound round with the picture', () => {
    const graph = valueAfter(buildReversedPreviewArgs(base), '-filter_complex') ?? ''
    expect(graph).toContain('atrim=start=0:end=4.000')
    expect(graph).toContain('areverse')
  })

  it('maps no audio at all for a silent clip', () => {
    const args = buildReversedPreviewArgs({ ...base, hasAudio: false })
    expect(args).not.toContain('areverse')
    expect(args).not.toContain('[a]')
  })
})

describe('the reversed preview stays out of the recorder s way', () => {
  it('caps its threads, on the way in and on the way out', () => {
    // Left alone FFmpeg takes a thread per core, which starves the capture's
    // acquire loop the same way a game does — and the buffer then records
    // repeated frames. Measured: 5 distinct frames a second in a 60 fps clip.
    const args = buildReversedPreviewArgs({
      clipPath: 'A.mp4',
      sourceIn: 0,
      sourceOut: 4,
      hasAudio: true,
      outputPath: 'rev.mp4',
    })

    const threads = args.filter((arg) => arg === '-threads')
    expect(threads).toHaveLength(2)
    expect(args.indexOf('-threads')).toBeLessThan(args.indexOf('-i'))
  })
})
