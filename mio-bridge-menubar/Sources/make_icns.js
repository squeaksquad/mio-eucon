#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const [iconsetDir, outFile] = process.argv.slice(2);
if (!iconsetDir || !outFile) {
  console.error('Usage: make_icns.js Icon.iconset Icon.icns');
  process.exit(1);
}

const entries = [
  ['ic11', 'icon_16x16@2x.png'],
  ['ic12', 'icon_32x32@2x.png'],
  ['ic07', 'icon_128x128.png'],
  ['ic13', 'icon_128x128@2x.png'],
  ['ic08', 'icon_256x256.png'],
  ['ic14', 'icon_256x256@2x.png'],
  ['ic09', 'icon_512x512.png'],
  ['ic10', 'icon_512x512@2x.png'],
].filter(([, file]) => fs.existsSync(path.join(iconsetDir, file)));

const chunks = entries.map(([type, file]) => {
  const png = fs.readFileSync(path.join(iconsetDir, file));
  const chunk = Buffer.alloc(8 + png.length);
  chunk.write(type, 0, 4, 'ascii');
  chunk.writeUInt32BE(chunk.length, 4);
  png.copy(chunk, 8);
  return chunk;
});

const totalLength = 8 + chunks.reduce((sum, chunk) => sum + chunk.length, 0);
const header = Buffer.alloc(8);
header.write('icns', 0, 4, 'ascii');
header.writeUInt32BE(totalLength, 4);

fs.writeFileSync(outFile, Buffer.concat([header, ...chunks], totalLength));
