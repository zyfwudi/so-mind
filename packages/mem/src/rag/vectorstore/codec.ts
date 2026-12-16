export function float32ToBuffer(v: Float32Array): Buffer {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}

export function bufferToFloat32(buf: Buffer | Uint8Array): Float32Array {
  const view = buf instanceof Buffer ? buf : Buffer.from(buf);
  const aligned = new Uint8Array(view.byteLength);
  aligned.set(view);
  return new Float32Array(aligned.buffer);
}

export function float32ToBase64(v: Float32Array): string {
  return float32ToBuffer(v).toString('base64');
}

export function base64ToFloat32(s: string): Float32Array {
  return bufferToFloat32(Buffer.from(s, 'base64'));
}
