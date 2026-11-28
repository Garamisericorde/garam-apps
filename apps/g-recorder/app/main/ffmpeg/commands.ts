import type { AppSettings, EncodeEffort, EncoderType } from '../../shared/types'
import { resolutionHeight } from '../../shared/presets'
import { KEYFRAME_INTERVAL_SECONDS, REVERSE_PREVIEW_HEIGHT } from '../settings/defaults'

// ─────────────────────────────────────────────────────────────────────────────
// Encoder argument helpers
// ─────────────────────────────────────────────────────────────────────────────

export interface VideoEncodeOptions {
  encoder: EncoderType
  /** CRF (x264) / CQ (hardware) value — ignored when targetBitrateKbps is set */
  quality: number
  /** Constant-bitrate target in kbps; when set, quality-based rate control is replaced */
  targetBitrateKbps?: number
  /** Peak bitrate cap in kbps (0 or undefined = uncapped) */
  maxBitrateKbps?: number
  /** GOP size in frames */
  gopSize?: number
  /**
   * Tune for an always-on capture rather than for the best picture.
   *
   * Export runs once and can take its time; the replay buffer runs for hours
   * *next to a game* and every cycle it spends is one the game does not get.
   * The quality-oriented settings are what made games stutter with the buffer
   * on, so capture asks for the low-latency variant of each encoder instead.
   */
  lowLatency?: boolean
  /** How hard the encoder works on an export; ignored while capturing */
  effort?: EncodeEffort
  /**
   * Cap on encoder worker threads (software encoding only).
   *
   * Left alone, x264 spawns a thread per core and saturates the CPU. Lowering
   * the process priority is not enough on its own — the threads still evict the
   * game's data from cache.
   */
  threads?: number
}

/**
 * Build the `-c:v …` portion of an FFmpeg command.
 *
 * Rate control follows the project rule: prefer constant quality, and only
 * switch to average bitrate when the caller needs a hard size target.
 * Note the NVENC mode is plain `vbr`: modern FFmpeg only offers constqp, vbr,
 * and cbr, so the old `vbr_hq` alias fails outright.
 */
/** Constant quality the buffer records at, before any ceiling */
const CAPTURE_QUALITY = 23

/**
 * A peak ceiling for the buffer, in kbps.
 *
 * Constant quality alone let a busy 1440p60 scene run at 37 Mbps, which is
 * 280 MB a minute written and deleted again — the buffer rewrites its whole
 * cache every couple of minutes, and that disk churn is felt as stutter in the
 * game it is recording. A ceiling is invisible in the picture and halves it.
 *
 * Scaled by pixels and rate rather than fixed, so 720p30 is not given a budget
 * meant for 1440p60: about 0.1 bits per pixel, which quality-based encoding
 * lands under except in the scenes that were spiking.
 */
function captureCeilingKbps(settings: AppSettings): number {
  const height = resolutionHeight(settings.resolution) ?? 1440
  const width = Math.round((height * 16) / 9)
  const bitsPerPixel = 0.1
  return Math.round((width * height * settings.fps * bitsPerPixel) / 1000)
}

/**
 * How hard the encoder works, which is the only real trade an export has.
 *
 * Every step slower is the same picture in a smaller file, paid for in export
 * time. Nothing about it changes what comes out looking like.
 */
function speedPreset(effort: EncodeEffort): string {
  if (effort === 'fast') return 'p4'
  return effort === 'small' ? 'p7' : 'p6'
}

function x264Preset(effort: EncodeEffort): string {
  if (effort === 'fast') return 'veryfast'
  return effort === 'small' ? 'slow' : 'medium'
}

export function buildVideoEncodeArgs(options: VideoEncodeOptions): string[] {
  const {
    encoder,
    quality,
    targetBitrateKbps,
    maxBitrateKbps,
    gopSize,
    lowLatency,
    effort = 'balanced',
  } = options
  const args: string[] = []

  const capKbps = targetBitrateKbps ?? (maxBitrateKbps && maxBitrateKbps > 0 ? maxBitrateKbps : 0)
  const rateCapArgs =
    capKbps > 0 ? ['-maxrate', `${capKbps}k`, '-bufsize', `${capKbps * 2}k`] : []

  switch (encoder) {
    case 'nvenc':
      if (lowLatency) {
        /*
         * Capture. 'll' drops the lookahead and the B-frame reordering that
         * 'hq' turns on, because both hold frames on the GPU while the game is
         * trying to use it.
         */
        args.push('-c:v', 'h264_nvenc', '-preset', 'p4', '-tune', 'll')
        args.push('-rc-lookahead', '0', '-bf', '0')
      } else {
        /*
         * Export, which is not racing anything.
         *
         * The capture settings were being used here too, and they are exactly
         * wrong for a file: no B-frames, no lookahead, no adaptive
         * quantisation, on a middling preset. That is why an export came out at
         * roughly three times the bitrate its picture was worth.
         *
         * B-frames are the single biggest saving H.264 has. b_ref_mode is
         * deliberately left alone: it needs Turing or newer, and NVENC errors
         * out rather than ignoring it on the older cards this app supports.
         */
        args.push('-c:v', 'h264_nvenc', '-preset', speedPreset(effort), '-tune', 'hq')
        args.push('-bf', '3', '-rc-lookahead', '20', '-spatial-aq', '1', '-aq-strength', '8')
      }

      if (targetBitrateKbps) {
        args.push('-rc', 'vbr', '-b:v', `${targetBitrateKbps}k`)
        // Two passes over a quarter-size frame. It costs little and it is the
        // difference between hitting a size target and missing it.
        if (!lowLatency) args.push('-multipass', 'qres')
      } else {
        args.push('-rc', 'vbr', '-cq', String(quality), '-b:v', '0')
      }
      args.push(...rateCapArgs)
      break

    case 'qsv':
      args.push('-c:v', 'h264_qsv', '-preset', lowLatency ? 'veryfast' : 'medium')
      if (targetBitrateKbps) {
        args.push('-b:v', `${targetBitrateKbps}k`)
      } else {
        args.push('-global_quality', String(quality), '-look_ahead', '0')
      }
      args.push(...rateCapArgs)
      break

    case 'amf':
      args.push('-c:v', 'h264_amf', '-quality', lowLatency ? 'speed' : 'balanced')
      if (targetBitrateKbps) {
        args.push('-rc', 'vbr_peak', '-b:v', `${targetBitrateKbps}k`)
      } else {
        args.push('-rc', 'cqp', '-qp_i', String(quality), '-qp_p', String(quality))
      }
      args.push(...rateCapArgs)
      break

    default:
      /*
       * 'ultrafast' with zerolatency is the difference between a playable game
       * and a slideshow, so the buffer takes it. An export is not racing
       * anything, and every step slower is a smaller file for the same picture.
       */
      args.push(
        '-c:v',
        'libx264',
        '-preset',
        lowLatency ? 'ultrafast' : x264Preset(effort),
      )
      if (lowLatency) args.push('-tune', 'zerolatency')
      if (targetBitrateKbps) {
        args.push('-b:v', `${targetBitrateKbps}k`)
      } else {
        args.push('-crf', String(quality))
      }
      args.push(...rateCapArgs)
      break
  }

  if (gopSize && gopSize > 0) {
    args.push('-g', String(gopSize), '-keyint_min', String(gopSize))
  }

  // Only software encoding has worker threads worth limiting; the hardware
  // encoders do the work on the GPU and ignore the flag.
  if (encoder === 'x264' && options.threads && options.threads > 0) {
    args.push('-threads', String(options.threads))
  }

  return args
}

// ─────────────────────────────────────────────────────────────────────────────
// Capture
// ─────────────────────────────────────────────────────────────────────────────

export interface CaptureOptions {
  settings: AppSettings
  encoder: EncoderType
  /** Use ddagrab (DXGI) instead of gdigrab */
  useDdagrab: boolean
  /**
   * Hand ddagrab's D3D11 frames to NVENC with no video filter at all.
   *
   * Cheapest path by two orders of magnitude, and mutually exclusive with any
   * filtering — inserting one forces the frames back through system memory,
   * which is the whole cost being avoided.
   */
  useD3d11Direct: boolean
  /** ddagrab frames can be mapped straight to NVENC (probed, not assumed) */
  useCudaZeroCopy: boolean
  /** DirectShow device for system audio, when enabled and available */
  systemAudioDevice: string | null
  /**
   * Take timestamped PCM in a streaming Matroska envelope on stdin.
   *
   * Windows exposes no loopback device on most machines, so this is the usual
   * case rather than the exception — the renderer captures it through Chromium
   * and feeds it here. Mutually exclusive with systemAudioDevice.
   */
  systemAudioPipe: { sampleRate: number; channels: number; codec: string } | null
  /** DirectShow device for the microphone, when enabled and available */
  micDevice: string | null
  /** Upper bound on x264 worker threads; see VideoEncodeOptions.threads */
  encoderThreads?: number
}

/**
 * A ddagrab packet owns a full-resolution GPU texture. A 512-packet queue can
 * retain several GB of VRAM while audio is opening or encoding falls behind,
 * competing with the game's textures. Keep only a few frames in flight.
 * Blocking this input pauses our capture, not the game producing the desktop.
 */
const VIDEO_QUEUE_SIZE = '4'

/** Audio packets are small and need room for scheduling jitter. */
const AUDIO_QUEUE_SIZE = '512'

/**
 * FFmpeg otherwise gives each filter graph a worker per logical CPU, even
 * with NVENC. Limit resize/color conversion too, not just the x264 encoder.
 */
const CAPTURE_FILTER_THREADS = '2'

// Correct each source before mixing: amix cannot recover discarded timestamps.
// first_pts trims audio captured before video opened and pads a late source.
const CAPTURE_AUDIO_SYNC = 'aresample=async=1000:first_pts=0'

function captureAudioMix(inputs: AudioInput[]): string {
  const sources = inputs.map((_, i) => `[${i + 1}:a]${CAPTURE_AUDIO_SYNC}[async${i}]`)
  const labels = inputs.map((_, i) => `[async${i}]`).join('')
  return sources.join(';') + ';' +
    `${labels}amix=inputs=${inputs.length}:duration=longest:dropout_transition=0[aout]`
}

/** One audio source, in the order FFmpeg will see it */
type AudioInput =
  | { kind: 'dshow'; device: string }
  | { kind: 'pipe'; format: { sampleRate: number; channels: number; codec: string } }

/**
 * Build the input + filter + encode portion shared by replay-buffer capture
 * and manual recording. Callers append their own output arguments.
 */
export function buildCaptureArgs(options: CaptureOptions): string[] {
  const { settings, encoder, useDdagrab } = options

  // System audio comes either from stdin (Chromium's loopback) or from a
  // DirectShow device, never both; the microphone is always DirectShow. Order
  // matters — it fixes the input indices the maps below refer to.
  const audioInputs: AudioInput[] = []
  if (options.systemAudioPipe) audioInputs.push({ kind: 'pipe', format: options.systemAudioPipe })
  else if (options.systemAudioDevice)
    audioInputs.push({ kind: 'dshow', device: options.systemAudioDevice })
  if (options.micDevice) audioInputs.push({ kind: 'dshow', device: options.micDevice })

  // `-progress` writes a machine-readable block to stdout every half second.
  // It is how the overlay knows the real frame rate: ddagrab pads its output to
  // the requested rate, so the interesting number is not `fps` but how many of
  // those frames were duplicates.
  const args: string[] = [
    '-hide_banner', '-loglevel', 'warning', '-progress', 'pipe:1',
    '-filter_threads', CAPTURE_FILTER_THREADS,
    '-filter_complex_threads', CAPTURE_FILTER_THREADS,
  ]

  // ── Video input ──
  if (useDdagrab) {
    const ddagrab = [
      `output_idx=${settings.monitorIndex}`,
      `framerate=${settings.fps}`,
      `draw_mouse=${settings.captureCursor ? 1 : 0}`,
    ].join(':')
    args.push(
      '-thread_queue_size', VIDEO_QUEUE_SIZE,
      '-use_wallclock_as_timestamps', '1',
      '-f', 'lavfi', '-i', `ddagrab=${ddagrab}`,
    )
  } else {
    args.push(
      '-thread_queue_size', VIDEO_QUEUE_SIZE,
      '-use_wallclock_as_timestamps', '1',
      '-f', 'gdigrab',
      '-framerate', String(settings.fps),
      '-draw_mouse', settings.captureCursor ? '1' : '0',
      '-i', 'desktop',
    )
  }

  // ── Audio inputs ──
  for (const input of audioInputs) {
    if (input.kind === 'pipe') {
      args.push(
        '-thread_queue_size', AUDIO_QUEUE_SIZE,
        // Timestamps belong to capture, not pipe arrival. Keep the original
        // offset from video instead of independently zeroing both inputs.
        '-isync', '0',
        '-probesize', '32',
        '-analyzeduration', '0',
        '-blocksize', String(1024 * input.format.channels * 2),
        '-f', 'matroska',
        '-i', 'pipe:0',
      )
    } else {
      args.push(
        '-thread_queue_size', AUDIO_QUEUE_SIZE,
        '-use_wallclock_as_timestamps', '1',
        '-isync', '0',
        '-f', 'dshow',
        '-audio_buffer_size', '50',
        '-rtbufsize', '64M',
        '-i', `audio=${input.device}`,
      )
    }
  }

  // ── Filters ──
  if (options.useD3d11Direct) {
    // Deliberately no video filter: the frames stay on the GPU from capture to
    // encoder. Audio still needs its mix, but that graph must not touch video.
    args.push('-map', '0:v:0')
    if (audioInputs.length > 1) {
      args.push(
        '-filter_complex',
        captureAudioMix(audioInputs),
        '-map',
        '[aout]',
      )
    } else if (audioInputs.length === 1) {
      args.push('-map', '1:a:0', '-af', CAPTURE_AUDIO_SYNC)
    }
  } else if (audioInputs.length > 1) {
    // Two sources need a mix, so the whole graph goes through -filter_complex
    const videoFilter = buildCaptureVideoFilter(settings, encoder, useDdagrab, options.useCudaZeroCopy)
    const graph =
      `[0:v]${videoFilter}[vout];` +
      captureAudioMix(audioInputs)
    args.push('-filter_complex', graph, '-map', '[vout]', '-map', '[aout]')
  } else {
    const videoFilter = buildCaptureVideoFilter(settings, encoder, useDdagrab, options.useCudaZeroCopy)
    args.push('-vf', videoFilter, '-map', '0:v:0')
    if (audioInputs.length === 1) {
      args.push('-map', '1:a:0', '-af', CAPTURE_AUDIO_SYNC)
    }
  }

  // ── Encoding ──
  args.push('-fps_mode', 'cfr', '-r', String(settings.fps))
  const gopSize = settings.fps * KEYFRAME_INTERVAL_SECONDS
  args.push(
    ...buildVideoEncodeArgs({
      encoder,
      quality: CAPTURE_QUALITY,
      maxBitrateKbps: captureCeilingKbps(settings),
      gopSize,
      lowLatency: true,
      threads: options.encoderThreads,
    }),
  )

  if (audioInputs.length > 0) {
    args.push('-c:a', 'aac', '-b:a', '160k', '-ar', '48000')
    // Closing the live pipe is the clean stop signal; stdin carries media and
    // cannot also accept FFmpeg's interactive 'q' command.
    if (options.systemAudioPipe) args.push('-shortest')
  } else {
    args.push('-an')
  }

  return args
}

/**
 * Video filter chain for capture.
 *
 * ddagrab hands over D3D11 GPU frames. Those can reach NVENC without leaving
 * the GPU, but only when the capture adapter and the NVIDIA device are the same
 * one — so that path is used only after `hasCudaZeroCopy` proved it works.
 * Everything else downloads the frames to system memory first. A naive
 * `ddagrab,scale_cuda` chain fails on both counts.
 */
function buildCaptureVideoFilter(
  settings: AppSettings,
  encoder: EncoderType,
  useDdagrab: boolean,
  useCudaZeroCopy: boolean,
): string {
  const height = resolutionHeight(settings.resolution)
  const filters: string[] = []

  if (useDdagrab && useCudaZeroCopy) {
    // Stay on the GPU: D3D11 -> CUDA -> scale/convert -> NVENC
    filters.push('hwmap=derive_device=cuda')
    filters.push(height ? `scale_cuda=w=-2:h=${height}:format=nv12` : 'scale_cuda=format=nv12')
    return filters.join(',')
  }

  if (useDdagrab) {
    // Bring frames back to system memory for software / non-CUDA encoders
    filters.push('hwdownload', 'format=bgra')
  }

  if (height) filters.push(`scale=-2:${height}:flags=fast_bilinear`)
  // Hardware encoders take nv12 natively; x264 expects planar yuv420p
  filters.push(encoder === 'x264' ? 'format=yuv420p' : 'format=nv12')

  return filters.join(',')
}

/** Output arguments that split capture into a rolling set of MP4 segments */
export function buildSegmentOutputArgs(
  segmentSeconds: number,
  segmentPattern: string,
  segmentListPath: string,
): string[] {
  return [
    '-f', 'segment',
    '-segment_time', String(segmentSeconds),
    '-segment_format', 'mp4',
    '-reset_timestamps', '1',
    // A CSV list of "filename,start,end" removes any need to guess timings
    '-segment_list', segmentListPath,
    '-segment_list_type', 'csv',
    '-segment_list_flags', '+live',
    '-strftime', '1',
    segmentPattern,
  ]
}

/** Output arguments for a single continuous recording file */
export function buildSingleFileOutputArgs(outputPath: string): string[] {
  return ['-movflags', '+faststart', '-y', outputPath]
}

// ─────────────────────────────────────────────────────────────────────────────
// Concat
// ─────────────────────────────────────────────────────────────────────────────

/** Fast lossless segment concat (no re-encode) */
export function buildConcatCopyArgs(concatListPath: string, outputPath: string): string[] {
  return [
    '-hide_banner',
    '-f', 'concat',
    '-safe', '0',
    '-i', concatListPath,
    '-c', 'copy',
    '-movflags', '+faststart',
    '-y',
    outputPath,
  ]
}

// ─────────────────────────────────────────────────────────────────────────────
// Export
// ─────────────────────────────────────────────────────────────────────────────

export interface CropRect {
  width: number
  height: number
  x: number
  y: number
}

export interface ClipExportOptions {
  /** How hard the encoder works; the same picture, a smaller file, more time */
  effort?: EncodeEffort
  clipPath: string
  outputPath: string
  inPoint: number
  outPoint: number
  /**
   * Pieces to keep, in order, when the clip has been cut into parts.
   *
   * Absent or single-entry means an ordinary trim, which takes the fast path:
   * `-ss` before `-i` seeks by keyframe and never decodes the discarded head.
   * Two or more has to decode the whole span and stitch, so it is only used
   * when something in the middle is actually being dropped.
   */
  ranges?: { start: number; end: number }[]
  encoder: EncoderType
  /** Final output dimensions, already rounded to even numbers by the caller */
  outWidth: number
  outHeight: number
  /** Centre crop applied before scaling, when an aspect ratio is forced */
  crop: CropRect | null
  /** 0 = keep the source frame rate */
  fps: number
  quality: number
  maxBitrateKbps: number
  audioBitrateKbps: number
  /** Playback speed multiplier */
  speed: number
  /** Audio gain; 0 mutes the track */
  volume: number
  hasAudio: boolean
  /** Set to force an average bitrate instead of constant quality */
  targetBitrateKbps?: number
}

// ─────────────────────────────────────────────────────────────────────────────
// Timeline export
// ─────────────────────────────────────────────────────────────────────────────

export interface TimelineExportItem {
  /** Index into the `-i` inputs, one per distinct source file */
  input: number
  start: number
  sourceIn: number
  sourceOut: number
  /** This clip's own loudness, 1 or absent being the source untouched */
  gain?: number
  /** Play this window backwards */
  reversed?: boolean
}

export interface TimelineExportOptions extends Omit<ClipExportOptions, 'ranges'> {
  /** Distinct source files, in the order they are passed as inputs */
  sources: string[]
  video: TimelineExportItem[]
  audio: TimelineExportItem[]
  /** Length of the output, which is the furthest edge on either lane */
  duration: number
}

/**
 * Render a two-lane timeline in one pass.
 *
 * Each lane is built as a strict sequence: every item is trimmed onto its own
 * branch, gaps are filled with generated black or silence, and the branches are
 * concatenated in order. Building it as a sequence rather than compositing onto
 * a background keeps the graph linear — the alternative, overlaying every item
 * onto a full-length canvas, decodes and blends the whole timeline once per
 * item.
 *
 * Two details are load-bearing:
 *
 * - `setpts=PTS-STARTPTS` on every branch. Without it a trimmed piece keeps its
 *   original timestamps and concat writes a clip with a hole where the source
 *   offset used to be.
 * - The filler is generated at the output's own size and rate. A black frame of
 *   a different size stops concat outright, which reads as a corrupt export.
 */
export function buildTimelineExportArgs(options: TimelineExportOptions): string[] {
  const includeAudio = options.audio.length > 0 && options.volume > 0
  const size = `${options.outWidth}x${options.outHeight}`
  const rate = options.fps > 0 ? options.fps : 30

  const parts: string[] = []
  const videoLabels: string[] = []
  const audioLabels: string[] = []

  let filler = 0
  let cursor = 0

  for (const item of [...options.video].sort((a, b) => a.start - b.start)) {
    if (item.start - cursor > 0.001) {
      const label = `bg${filler++}`
      parts.push(
        `color=c=black:s=${size}:r=${rate}:d=${(item.start - cursor).toFixed(3)}[${label}]`,
      )
      videoLabels.push(`[${label}]`)
    }

    const label = `v${videoLabels.length}`
    parts.push(
      `[${item.input}:v]trim=start=${item.sourceIn.toFixed(3)}:end=${item.sourceOut.toFixed(3)},` +
        `setpts=PTS-STARTPTS,scale=${options.outWidth}:${options.outHeight}:flags=lanczos,` +
        // concat needs every branch to agree on size, rate, aspect AND pixel
        // format. Two clips from different sources rarely agree on the last
        // one, and concat refuses outright rather than converting.
        `fps=${rate},setsar=1,format=yuv420p` +
        // Last in the branch on purpose: `reverse` holds every frame it is
        // given until the piece ends, so it is fed frames that have already
        // been scaled to the output and thinned to its rate. Reversing first
        // would buffer the source's own pixels, which on a 1440p60 capture is
        // several times the memory for the same result.
        (item.reversed ? ',reverse,setpts=PTS-STARTPTS' : '') +
        `[${label}]`,
    )
    videoLabels.push(`[${label}]`)
    cursor = item.start + (item.sourceOut - item.sourceIn)
  }

  if (includeAudio) {
    let silence = 0
    let audioCursor = 0

    for (const item of [...options.audio].sort((a, b) => a.start - b.start)) {
      if (item.start - audioCursor > 0.001) {
        const label = `sil${silence++}`
        parts.push(
          `anullsrc=r=48000:cl=stereo:d=${(item.start - audioCursor).toFixed(3)},` +
            `aformat=sample_rates=48000:channel_layouts=stereo[${label}]`,
        )
        audioLabels.push(`[${label}]`)
      }

      const label = `a${audioLabels.length}`
      // Per-clip gain, applied before the branches are joined: after the concat
      // there is only one stream and no way to tell the clips apart again.
      const gain = item.gain ?? 1
      const gainFilter = Math.abs(gain - 1) > 0.001 ? `volume=${gain.toFixed(3)},` : ''
      parts.push(
        `[${item.input}:a]atrim=start=${item.sourceIn.toFixed(3)}:end=${item.sourceOut.toFixed(3)},` +
          gainFilter +
          (item.reversed ? 'areverse,' : '') +
          // Same agreement on the audio side: a mono track next to a stereo one
          // stops the concat, and a game capture beside a phone clip is exactly
          // that pair.
          `asetpts=PTS-STARTPTS,aformat=sample_rates=48000:channel_layouts=stereo[${label}]`,
      )
      audioLabels.push(`[${label}]`)
      audioCursor = item.start + (item.sourceOut - item.sourceIn)
    }
  }

  if (videoLabels.length === 0) return []

  parts.push(`${videoLabels.join('')}concat=n=${videoLabels.length}:v=1:a=0[vcat]`)
  const speedFilter =
    options.speed !== 1 ? `,setpts=${(1 / options.speed).toFixed(6)}*PTS` : ''
  parts.push(`[vcat]null${speedFilter}[vout]`)

  if (includeAudio) {
    parts.push(`${audioLabels.join('')}concat=n=${audioLabels.length}:v=0:a=1[acat]`)
    parts.push(`[acat]${buildExportAudioFilter(options)}[aout]`)
  }

  const args: string[] = ['-hide_banner', '-nostdin']
  for (const source of options.sources) args.push('-i', source)

  args.push('-filter_complex', parts.join(';'), '-map', '[vout]')

  if (includeAudio) {
    args.push('-map', '[aout]', '-c:a', 'aac', '-b:a', `${options.audioBitrateKbps}k`)
  } else {
    args.push('-an')
  }

  args.push(
    ...buildVideoEncodeArgs({
      encoder: options.encoder,
      quality: options.quality,
      maxBitrateKbps: options.maxBitrateKbps,
      targetBitrateKbps: options.targetBitrateKbps,
      effort: options.effort,
    }),
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    '-progress', 'pipe:1',
    '-stats_period', '0.5',
    '-nostats',
    '-y',
    options.outputPath,
  )

  return args
}

/**
 * Trim + transcode a clip.
 *
 * `-ss` is placed before `-i` so FFmpeg seeks by keyframe first (fast even on
 * long replays) and `-accurate_seek` keeps the cut frame-exact.
 */
export function buildClipExportArgs(options: ClipExportOptions): string[] {
  const kept = (options.ranges ?? []).filter((r) => r.end - r.start > 0.01)
  if (kept.length > 1) return buildStitchedExportArgs(options, kept)

  const sourceDuration = Math.max(options.outPoint - options.inPoint, 0.05)
  const includeAudio = options.hasAudio && options.volume > 0

  // `-t` after `-i` caps the OUTPUT duration, and setpts has already shortened
  // (or stretched) the timeline by `speed`. Passing the source length here would
  // silently export the wrong amount of footage whenever speed is not 1.
  const outputDuration = sourceDuration / (options.speed > 0 ? options.speed : 1)

  const args: string[] = [
    '-hide_banner',
    '-nostdin',
    '-accurate_seek',
    '-ss', options.inPoint.toFixed(3),
    '-i', options.clipPath,
    '-t', outputDuration.toFixed(3),
    '-vf', buildExportVideoFilter(options),
    '-map', '0:v:0',
  ]

  if (includeAudio) {
    args.push('-map', '0:a:0?', '-af', buildExportAudioFilter(options))
    args.push('-c:a', 'aac', '-b:a', `${options.audioBitrateKbps}k`)
  } else {
    args.push('-an')
  }

  args.push(
    ...buildVideoEncodeArgs({
      encoder: options.encoder,
      quality: options.quality,
      maxBitrateKbps: options.maxBitrateKbps,
      targetBitrateKbps: options.targetBitrateKbps,
      effort: options.effort,
    }),
  )

  args.push(
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    // Machine-readable progress on stdout; the human-readable bar is suppressed
    '-progress', 'pipe:1',
    '-stats_period', '0.5',
    '-nostats',
    '-y',
    options.outputPath,
  )

  return args
}

/**
 * Export several kept pieces as one continuous clip.
 *
 * Each piece is trimmed on its own branch and the branches are concatenated
 * before the usual crop/scale/speed chain, so the transforms are described once
 * rather than per piece. `setpts=PTS-STARTPTS` on every branch is what makes
 * concat work: without it the second piece keeps its original timestamps and
 * the muxer writes a clip with a hole where the gap used to be.
 */
function buildStitchedExportArgs(
  options: ClipExportOptions,
  kept: { start: number; end: number }[],
): string[] {
  const includeAudio = options.hasAudio && options.volume > 0
  const parts: string[] = []

  kept.forEach((range, index) => {
    const trim = `trim=start=${range.start.toFixed(3)}:end=${range.end.toFixed(3)}`
    parts.push(`[0:v]${trim},setpts=PTS-STARTPTS[v${index}]`)
    if (includeAudio) {
      const atrim = `atrim=start=${range.start.toFixed(3)}:end=${range.end.toFixed(3)}`
      parts.push(`[0:a]${atrim},asetpts=PTS-STARTPTS[a${index}]`)
    }
  })

  const videoLabels = kept.map((_, i) => `[v${i}]`).join('')
  const audioLabels = kept.map((_, i) => `[a${i}]`).join('')

  parts.push(`${videoLabels}concat=n=${kept.length}:v=1:a=0[vcat]`)
  parts.push(`[vcat]${buildExportVideoFilter(options)}[vout]`)

  if (includeAudio) {
    parts.push(`${audioLabels}concat=n=${kept.length}:v=0:a=1[acat]`)
    parts.push(`[acat]${buildExportAudioFilter(options)}[aout]`)
  }

  const args: string[] = [
    '-hide_banner',
    '-nostdin',
    '-i', options.clipPath,
    '-filter_complex', parts.join(';'),
    '-map', '[vout]',
  ]

  if (includeAudio) {
    args.push('-map', '[aout]', '-c:a', 'aac', '-b:a', `${options.audioBitrateKbps}k`)
  } else {
    args.push('-an')
  }

  args.push(
    ...buildVideoEncodeArgs({
      encoder: options.encoder,
      quality: options.quality,
      maxBitrateKbps: options.maxBitrateKbps,
      targetBitrateKbps: options.targetBitrateKbps,
      effort: options.effort,
    }),
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    '-progress', 'pipe:1',
    '-stats_period', '0.5',
    '-nostats',
    '-y',
    options.outputPath,
  )

  return args
}

function buildExportVideoFilter(options: ClipExportOptions): string {
  const filters: string[] = []

  if (options.crop) {
    const { width, height, x, y } = options.crop
    filters.push(`crop=${width}:${height}:${x}:${y}`)
  }

  filters.push(`scale=${options.outWidth}:${options.outHeight}:flags=lanczos`)

  // setpts must come before fps: retiming first, then resampling, lands the
  // output on the requested frame rate. The other order multiplies it by speed.
  if (options.speed !== 1) filters.push(`setpts=${(1 / options.speed).toFixed(6)}*PTS`)
  if (options.fps > 0) filters.push(`fps=${options.fps}`)

  return filters.join(',')
}

function buildExportAudioFilter(options: ClipExportOptions): string {
  const filters: string[] = []

  // atempo only accepts 0.5–2.0 per instance, so chain it for extreme speeds
  let remaining = options.speed
  while (remaining > 2.0001) {
    filters.push('atempo=2.0')
    remaining /= 2
  }
  while (remaining < 0.4999) {
    filters.push('atempo=0.5')
    remaining *= 2
  }
  if (Math.abs(remaining - 1) > 0.0001) {
    filters.push(`atempo=${trimZeros(remaining.toFixed(4))}`)
  }

  if (options.volume !== 1) filters.push(`volume=${options.volume.toFixed(2)}`)

  return filters.length > 0 ? filters.join(',') : 'anull'
}

/** "2.0000" -> "2.0", so the generated filter reads cleanly in the logs */
function trimZeros(value: string): string {
  return value.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '.0')
}

// ─────────────────────────────────────────────────────────────────────────────
// GIF export
// ─────────────────────────────────────────────────────────────────────────────

export interface GifExportOptions {
  clipPath: string
  outputPath: string
  inPoint: number
  outPoint: number
  outWidth: number
  outHeight: number
  crop: CropRect | null
  fps: number
  speed: number
}

/**
 * Single-pass GIF export. A generated palette keeps the file small without the
 * banding a default 256-colour conversion produces.
 */
export function buildGifExportArgs(options: GifExportOptions): string[] {
  const sourceDuration = Math.max(options.outPoint - options.inPoint, 0.05)
  const outputDuration = sourceDuration / (options.speed > 0 ? options.speed : 1)
  const pre: string[] = []

  if (options.crop) {
    const { width, height, x, y } = options.crop
    pre.push(`crop=${width}:${height}:${x}:${y}`)
  }
  pre.push(`scale=${options.outWidth}:${options.outHeight}:flags=lanczos`)
  if (options.speed !== 1) pre.push(`setpts=${(1 / options.speed).toFixed(6)}*PTS`)
  pre.push(`fps=${options.fps}`)

  const graph =
    `[0:v]${pre.join(',')},split[a][b];` +
    `[a]palettegen=stats_mode=diff[p];` +
    `[b][p]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle`

  return [
    '-hide_banner',
    '-nostdin',
    '-accurate_seek',
    '-ss', options.inPoint.toFixed(3),
    '-i', options.clipPath,
    '-t', outputDuration.toFixed(3),
    '-filter_complex', graph,
    '-loop', '0',
    '-progress', 'pipe:1',
    '-stats_period', '0.5',
    '-nostats',
    '-y',
    options.outputPath,
  ]
}

// ─────────────────────────────────────────────────────────────────────────────
// Probing & thumbnails
// ─────────────────────────────────────────────────────────────────────────────

/** ffprobe arguments returning stream + format metadata as JSON on stdout */
export function buildProbeArgs(clipPath: string): string[] {
  return [
    '-hide_banner',
    '-v', 'error',
    '-show_entries',
    'format=duration,size:stream=codec_type,width,height,avg_frame_rate',
    '-of', 'json',
    clipPath,
  ]
}

/**
 * A reversed copy of one clip's window, for the preview to play forwards.
 *
 * Deliberately small and quick rather than good: it is watched in a pane a few
 * hundred pixels tall, and the export renders the real thing from the source.
 * x264 rather than NVENC because the replay buffer usually has the hardware
 * encoder, and a preview must never be the reason a recording drops frames.
 *
 * `reverse` sits last, after the scale, so it buffers frames at preview size
 * rather than at the source's — a ten-second 1440p60 clip is over three
 * gigabytes of raw frames before the scale and a tenth of that after it.
 */
export function buildReversedPreviewArgs(options: {
  clipPath: string
  sourceIn: number
  sourceOut: number
  hasAudio: boolean
  outputPath: string
}): string[] {
  const length = Math.max(options.sourceOut - options.sourceIn, 0)
  /*
   * The window is reached by seeking the input, not by trimming a stream
   * decoded from the start of the file. Trimming alone made a five-second
   * preview two minutes into a recording decode the whole two minutes first,
   * and that decoding is not free: it competes with the replay buffer for the
   * same hardware, and a starved capture writes repeated frames.
   *
   * The trim stays, rebased to zero, because seeking alone rounds the window
   * out by a frame. Together they are exactly the frames the item holds —
   * measured frame by frame against decoding the file from its start — at a
   * fifth of the cost.
   */
  const trim = `trim=start=0:end=${length.toFixed(3)}`
  const parts = [
    `[0:v]${trim},setpts=PTS-STARTPTS,` +
      // Only ever downwards: scaling a 720p capture up would cost time and
      // memory to show exactly what it already showed.
      `scale=-2:'min(${REVERSE_PREVIEW_HEIGHT},ih)':flags=fast_bilinear,` +
      `format=yuv420p,reverse,setpts=PTS-STARTPTS[v]`,
  ]

  if (options.hasAudio) {
    parts.push(
      `[0:a]a${trim},areverse,asetpts=PTS-STARTPTS,` +
        `aformat=sample_rates=48000:channel_layouts=stereo[a]`,
    )
  }

  const args = [
    '-hide_banner',
    '-v', 'error',
    '-nostdin',
    /*
     * Kept on a short leash. Decoding H.264 happens on the CPU, and left alone
     * FFmpeg takes a thread per core — which starves the capture's acquire loop
     * exactly the way a game does, and the buffer then records repeated frames.
     * A preview must never cost a recording.
     */
    '-threads', '2',
    '-ss', options.sourceIn.toFixed(3),
    '-i', options.clipPath,
    '-filter_complex', parts.join(';'),
    '-map', '[v]',
  ]

  if (options.hasAudio) args.push('-map', '[a]', '-c:a', 'aac', '-b:a', '128k')

  args.push(
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-threads', '2',
    '-crf', '26',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    '-y',
    options.outputPath,
  )

  return args
}

/**
 * Extract a single frame at `timestamp` as a small JPEG, used to build the
 * editor's timeline strip.
 */
export function buildThumbnailArgs(
  clipPath: string,
  timestamp: number,
  width: number,
  outputPath: string,
  /**
   * Pick the most representative frame of the next second or so, rather than
   * whichever one the seek happens to land on.
   *
   * For the strip along the timeline that would be wrong — each frame there
   * stands for a moment and has to be that moment. For a poster it is the
   * difference between a picture of the clip and a picture of the black frame
   * it opened on.
   */
  representative = false,
): string[] {
  return [
    '-hide_banner',
    '-v', 'error',
    '-noaccurate_seek',
    '-ss', timestamp.toFixed(3),
    '-i', clipPath,
    '-frames:v', '1',
    '-vf',
    representative
      ? `thumbnail=100,scale=${width}:-2:flags=fast_bilinear`
      : `scale=${width}:-2:flags=fast_bilinear`,
    '-q:v', '6',
    '-f', 'image2',
    '-y',
    outputPath,
  ]
}
