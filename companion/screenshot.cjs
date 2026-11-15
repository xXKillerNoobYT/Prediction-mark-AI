'use strict';
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const MAX_IMAGE_BYTES = 512 * 1024;
const MAX_IMAGE_BODY = 710 * 1024;
const IMAGE_TTL_MS = 15000;
const IMAGE_KIND = 'about-settlement-terms';
const SIGNATURE = Buffer.from([137,80,78,71,13,10,26,10]);

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// Canvas PNGs need no text/EXIF chunks. Reject metadata and unknown formats rather
// than forwarding bytes that the owned-tab crop did not explicitly intend.
function validatePng(dataUrl) {
  if (typeof dataUrl !== 'string' || dataUrl.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 22
    || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(dataUrl)) throw Error('invalid image');
  const encoded = dataUrl.slice(22);
  if (encoded.length % 4) throw Error('invalid image');
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > MAX_IMAGE_BYTES || bytes.toString('base64') !== encoded
    || !bytes.subarray(0, 8).equals(SIGNATURE)) throw Error('invalid image');
  let offset = 8, width = null, height = null, channels = null, ended = false;
  const compressed = [];
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) throw Error('invalid image');
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) throw Error('invalid image');
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, end - 4);
    if (crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) throw Error('invalid image');
    if (type === 'IHDR' && offset === 8 && length === 13) {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      channels = data[9] === 6 ? 4 : data[9] === 2 ? 3 : null;
      if (width < 256 || width > 1024 || height < 256 || height > 1024
        || width * height < 78400 || data[8] !== 8 || !channels
        || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) throw Error('invalid image');
    } else if (type === 'IDAT' && width && !ended) compressed.push(data);
    else if (type === 'IEND' && length === 0 && compressed.length && end === bytes.length) ended = true;
    else if (!(['sRGB','gAMA','cHRM','pHYs'].includes(type) && width && !compressed.length
      && length === ({sRGB:1,gAMA:4,cHRM:32,pHYs:9})[type])) throw Error('invalid image');
    offset = end;
  }
  if (!ended) throw Error('invalid image');
  const rowBytes = width * channels + 1;
  const pixels = zlib.inflateSync(Buffer.concat(compressed), {maxOutputLength:rowBytes * height});
  if (pixels.length !== rowBytes * height) throw Error('invalid image');
  for (let row = 0; row < height; row++) if (pixels[row * rowBytes] > 4) throw Error('invalid image');
  return {width,height,bytes:bytes.length,imageHash:crypto.createHash('sha256').update(bytes).digest('hex')};
}

function freshResearchContext(packet, now) {
  const current = packet?.current;
  const o = current?.observation;
  const observedAt = Date.parse(o?.observedAt), spotAt = Date.parse(current?.spotContext?.observedAt);
  const start = Date.parse(o?.window?.start), end = Date.parse(o?.window?.end);
  return !!(packet?.schemaVersion === 'btc-context/v1' && o?.roundKey && o?.terms && o?.threshold && o?.title
    && /^https:\/\/robinhood\.com\/events\/[A-Za-z0-9-]+$/.test(o.sourceUrl)
    && ['fresh','incomplete'].includes(current.status)
    && now >= start && now < end && end - start === 900000
    && now >= observedAt && now - observedAt < 30000 && observedAt >= start
    && now >= spotAt && now - spotAt < 30000
    && (!o.conflicts || o.conflicts.length === 0));
}

function validateImage(body, packet, now) {
  const capturedAt = Date.parse(body?.capturedAt);
  const o = packet?.current?.observation;
  if (body?.kind !== IMAGE_KIND || !freshResearchContext(packet, now)
    || body.roundKey !== o.roundKey || body.sourceUrl !== o.sourceUrl
    || !Number.isFinite(capturedAt) || capturedAt > now || now - capturedAt >= IMAGE_TTL_MS
    || capturedAt < Date.parse(o.window.start)) throw Error('invalid image binding');
  const png = validatePng(body.dataUrl);
  const metadata = {...png,kind:IMAGE_KIND,capturedAt:new Date(capturedAt).toISOString(),
    roundKey:o.roundKey,sourceUrl:o.sourceUrl};
  return {dataUrl:body.dataUrl,metadata};
}

module.exports = {MAX_IMAGE_BYTES,MAX_IMAGE_BODY,IMAGE_TTL_MS,IMAGE_KIND,validatePng,validateImage,freshResearchContext};
