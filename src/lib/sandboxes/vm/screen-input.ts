import "server-only";

const VERSION = Buffer.from("RFB 003.008\n");
// The desktop template uses Xvnc with SecurityTypes None behind pinned SSH.
// The last byte requests a shared session (exclusive init can evict viewers).
const HANDSHAKE = [VERSION, Buffer.from([1]), Buffer.from([1])];
const EMPTY = Buffer.alloc(0);

// Offer noVNC's framebuffer encodings and display/update extensions. Omit
// extensions that change client input framing (extended mouse/clipboard).
const encodings = new Set([
  0,
  1,
  2,
  5,
  6,
  7,
  16,
  21,
  50,
  -260, // image encodings
  -223,
  -224,
  -239,
  -258,
  -261,
  -307,
  -308,
  -312,
  -313,
  0x574d5664,
]);

function restrictEncodings(message: Buffer) {
  for (let pos = 4; pos < message.length; pos += 4) {
    const encoding = message.readInt32BE(pos);
    if (
      encodings.has(encoding) ||
      (encoding >= -32 && encoding <= -23) ||
      (encoding >= -256 && encoding <= -247)
    )
      continue;
    message.writeInt32BE(0, pos); // Raw is always supported.
  }
}

function messageSize(data: Buffer): number | undefined {
  switch (data[0]) {
    case 0:
      return 20; // SetPixelFormat
    case 2:
      return data.length >= 4 ? 4 + 4 * data.readUInt16BE(2) : undefined;
    case 3:
      return 10; // FramebufferUpdateRequest
    case 4:
      return 8; // KeyEvent
    case 5:
      return 6; // PointerEvent
    case 6:
      return data.length >= 8 ? 8 + data.readUInt32BE(4) : undefined;
    case 150:
      return 10; // EnableContinuousUpdates
    case 248: // ClientFence
      if (data.length < 9) return undefined;
      if (data[8] <= 64) return 9 + data[8];
      break;
    case 251:
      return data.length >= 8 ? 8 + 16 * data[6] : undefined; // SetDesktopSize
    case 255: // QEMU ExtendedKeyEvent
      if (data.length < 2) return undefined;
      if (data[1] === 0) return 12;
      break;
  }
  throw new Error("Unsupported RFB message");
}

/** RFB is a byte stream: neither an input event nor a handshake step needs to
 * align with a WebSocket frame. Only forward complete, classified messages. */
export class VmScreenInput {
  private handshake = 0;
  private pending: Buffer = EMPTY;
  private used = 0;
  private fragments = 0;
  private bannerBytes = 0;

  constructor(
    private limit: number,
    private fragmentLimit: number,
  ) {}

  acceptsServerBanner(chunk: Buffer) {
    const count = Math.min(VERSION.length - this.bannerBytes, chunk.length);
    for (let i = 0; i < count; i++) {
      if (chunk[i] !== VERSION[this.bannerBytes + i]) return false;
    }
    this.bannerBytes += count;
    return true;
  }

  accept(chunk: Buffer, control: boolean, forward: (data: Buffer) => void) {
    if (!chunk.length) return;
    if (this.bannerBytes !== VERSION.length)
      throw new Error("Missing RFB banner");
    if (
      this.used + chunk.length > this.limit ||
      ++this.fragments > this.fragmentLimit
    )
      throw new Error("RFB input buffer exceeded");
    let data = chunk;
    if (this.used) {
      const required = this.used + chunk.length;
      if (required > this.pending.length) {
        const next = Buffer.allocUnsafe(
          Math.min(this.limit, Math.max(required, this.pending.length * 2)),
        );
        this.pending.copy(next, 0, 0, this.used);
        this.pending = next;
      }
      chunk.copy(this.pending, this.used);
      data = this.pending.subarray(0, required);
    }
    this.used = 0;
    let messages = 0;
    while (data.length) {
      if (++messages > this.fragmentLimit)
        throw new Error("Too many RFB messages");
      const expected = HANDSHAKE[this.handshake];
      const size = expected ? expected.length : messageSize(data);
      if (size !== undefined && size > this.limit)
        throw new Error("RFB message too large");
      if (size === undefined || size > data.length) {
        // Forwarded slices may still be queued on stdin. Never recycle their storage.
        if (
          data.buffer !== this.pending.buffer ||
          data.byteOffset !== this.pending.byteOffset
        )
          this.pending = Buffer.from(data);
        this.used = data.length;
        return;
      }
      const message = data.subarray(0, size);
      const type = message[0];
      if (expected) {
        if (!expected.equals(message))
          throw new Error("Unsupported RFB handshake");
        this.handshake++;
        forward(message);
      } else if (
        type === 0 ||
        type === 2 ||
        type === 3 ||
        type === 150 ||
        type === 248
      ) {
        if (type === 2) restrictEncodings(message);
        forward(message);
      } else if (control) {
        forward(message);
      }
      data = data.subarray(size);
      this.fragments = data.length ? 1 : 0;
    }
    this.pending = EMPTY;
  }
}
