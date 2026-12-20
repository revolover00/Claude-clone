// Minimal PDF text extractor: inflates FlateDecode content streams and pulls
// text from Tj / TJ / ' / " operators. Good enough to read arXiv papers.
import fs from "node:fs";
import zlib from "node:zlib";

const [, , inputPath, outputPath] = process.argv;
if (!inputPath || !outputPath) {
  console.error("usage: node extract-pdf-text.mjs <input.pdf> <output.txt>");
  process.exit(1);
}

const data = fs.readFileSync(inputPath);

function inflateStreams(buffer) {
  const chunks = [];
  const marker = Buffer.from("stream");
  let index = 0;
  while (true) {
    const start = buffer.indexOf(marker, index);
    if (start === -1) break;
    let bodyStart = start + 6;
    if (buffer[bodyStart] === 0x0d) bodyStart += 1;
    if (buffer[bodyStart] === 0x0a) bodyStart += 1;
    const end = buffer.indexOf(Buffer.from("endstream"), bodyStart);
    if (end === -1) break;
    const raw = buffer.subarray(bodyStart, end);
    for (const attempt of [
      () => zlib.inflateSync(raw),
      () => zlib.inflateRawSync(raw),
      () => raw,
    ]) {
      try {
        chunks.push(attempt());
        break;
      } catch {
        /* try next */
      }
    }
    index = end + 9;
  }
  return Buffer.concat(chunks);
}

function decodePdfString(body) {
  let out = "";
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch !== 0x5c) {
      out += String.fromCharCode(ch);
      continue;
    }
    const next = body[++i];
    switch (next) {
      case 0x6e: out += "\n"; break;
      case 0x72: out += "\r"; break;
      case 0x74: out += "\t"; break;
      case 0x62: out += "\b"; break;
      case 0x66: out += "\f"; break;
      case 0x28: out += "("; break;
      case 0x29: out += ")"; break;
      case 0x5c: out += "\\"; break;
      default:
        if (next >= 0x30 && next <= 0x37) {
          let octal = String.fromCharCode(next);
          while (octal.length < 3 && body[i + 1] >= 0x30 && body[i + 1] <= 0x37) {
            octal += String.fromCharCode(body[++i]);
          }
          out += String.fromCharCode(parseInt(octal, 8));
        } else if (next === 0x0d) {
          if (body[i + 1] === 0x0a) i += 1;
        } else if (next !== 0x0a) {
          out += String.fromCharCode(next);
        }
    }
  }
  return out;
}

function extractText(content) {
  const text = content.toString("latin1");
  const pieces = [];
  const operator = /(?>\(((?:\\.|[^\\()])*)\)|(?:<([0-9A-Fa-f\s]+)>))\s*(?:Tj|TJ|'|")/g;
  for (const match of text.matchAll(operator)) {
    if (match[1] !== undefined) {
      pieces.push(decodePdfString(match[1]));
    } else {
      const hex = match[2].replace(/\s+/g, "");
      let decoded = "";
      for (let i = 0; i + 1 < hex.length; i += 2) {
        decoded += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
      }
      pieces.push(decoded);
    }
  }
  // TJ arrays: split glyphs with kerning numbers — treat big gaps as spaces.
  return pieces
    .join(" ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\s+/g, " ");
}

const streams = inflateStreams(data);
const pageTexts = [];
const marker = Buffer.from("BT");
let index = 0;
while (true) {
  const start = streams.indexOf(marker, index);
  if (start === -1) break;
  const end = streams.indexOf(Buffer.from("ET"), start);
  const block = streams.subarray(start, end === -1 ? start + 20000 : end).toString("latin1");
  const extracted = extractText(Buffer.from(block, "latin1")).trim();
  if (extracted) pageTexts.push(extracted);
  index = end === -1 ? start + 2 : end + 2;
}

fs.writeFileSync(outputPath, pageTexts.join("\n\n===== BLOCK =====\n\n"), "utf8");
console.log(`blocks: ${pageTexts.length}, chars: ${pageTexts.join("").length}`);
