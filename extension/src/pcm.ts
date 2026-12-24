// A clock is in browser wall-clock milliseconds at the first sample in the packet.
export const rate = 16000;
export function pcmPacket(epoch: number, offset: number, clock: number, pcm: Int16Array) {
  const packet = new ArrayBuffer(16 + 2 * pcm.length);
  const header = new DataView(packet);
  header.setUint32(0, epoch, true);
  header.setUint32(4, offset, true);
  header.setFloat64(8, clock, true);
  for (let i = 0; i < pcm.length; i++) header.setInt16(16 + 2 * i, pcm[i], true);
  return packet;
}
