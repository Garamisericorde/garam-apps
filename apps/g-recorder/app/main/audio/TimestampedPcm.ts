/**
 * A streaming Matroska envelope for uncompressed PCM. Raw s16le has no place
 * for capture timestamps: FFmpeg otherwise invents them by counting samples,
 * losing both the startup offset and any gaps in Chromium's audio delivery.
 * Encoding stays in FFmpeg; this only frames the existing PCM bytes.
 */

function uint(value: number): Buffer {
  let size = 1
  while (value >= 2 ** (size * 8)) size++
  const bytes = Buffer.alloc(size)
  for (let i = size - 1; i >= 0; i--) {
    bytes[i] = value % 256
    value = Math.floor(value / 256)
  }
  return bytes
}

function element(id: string, data: Buffer): Buffer {
  let size = 1
  // The all-ones size is reserved for unknown-length elements.
  while (data.length >= 2 ** (7 * size) - 1) size++
  const length = Buffer.alloc(size)
  let remaining = data.length
  for (let i = size - 1; i >= 0; i--) {
    length[i] = remaining % 256
    remaining = Math.floor(remaining / 256)
  }
  length[0] |= 1 << (8 - size)
  return Buffer.concat([Buffer.from(id, 'hex'), length, data])
}

const integer = (id: string, value: number): Buffer => element(id, uint(value))
const string = (id: string, value: string): Buffer => element(id, Buffer.from(value))
const master = (id: string, children: Buffer[]): Buffer => element(id, Buffer.concat(children))

export function pcmStreamHeader(sampleRate: number, channels: number): Buffer {
  const rate = Buffer.alloc(8)
  rate.writeDoubleBE(sampleRate)
  return Buffer.concat([
    master('1a45dfa3', [
      integer('4286', 1), integer('42f7', 1), integer('42f2', 4), integer('42f3', 8),
      string('4282', 'matroska'), integer('4287', 4), integer('4285', 2),
    ]),
    // Segment with unknown size: the pipe is live and cannot be sought.
    Buffer.from('1853806701ffffffffffffff', 'hex'),
    master('1549a966', [
      integer('2ad7b1', 1_000_000), // millisecond timestamps
      string('4d80', 'g-recorder'), string('5741', 'g-recorder'),
    ]),
    master('1654ae6b', [master('ae', [
      integer('d7', 1), integer('73c5', 1), integer('83', 2),
      string('86', 'A_PCM/INT/LIT'),
      master('e1', [element('b5', rate), integer('9f', channels), integer('6264', 16)]),
    ])]),
  ])
}

/** One cluster per chunk keeps timestamps independent of pipe read boundaries. */
export function timestampedPcmChunk(pcm: Buffer, timestampMs: number): Buffer {
  return master('1f43b675', [
    integer('e7', Math.round(timestampMs)),
    // Track 1, relative timestamp 0, keyframe, no lacing.
    element('a3', Buffer.concat([Buffer.from([0x81, 0, 0, 0x80]), pcm])),
  ])
}
