// Minimal ISO/IEC 18004 Byte-mode QR generator (Error Correction Level L, Versions 1-9).

type VersionSpec = {
  version: number;
  dataCodewords: number;
  ecPerBlock: number;
  blocks: number;
  alignment: number[];
  remainderBits: number;
};

const VERSIONS: VersionSpec[] = [
  { version: 1, dataCodewords: 19, ecPerBlock: 7, blocks: 1, alignment: [], remainderBits: 0 },
  { version: 2, dataCodewords: 34, ecPerBlock: 10, blocks: 1, alignment: [6, 18], remainderBits: 7 },
  { version: 3, dataCodewords: 55, ecPerBlock: 15, blocks: 1, alignment: [6, 22], remainderBits: 7 },
  { version: 4, dataCodewords: 80, ecPerBlock: 20, blocks: 1, alignment: [6, 26], remainderBits: 7 },
  { version: 5, dataCodewords: 108, ecPerBlock: 26, blocks: 1, alignment: [6, 30], remainderBits: 7 },
  { version: 6, dataCodewords: 136, ecPerBlock: 18, blocks: 2, alignment: [6, 34], remainderBits: 7 },
  { version: 7, dataCodewords: 156, ecPerBlock: 20, blocks: 2, alignment: [6, 22, 38], remainderBits: 0 },
  { version: 8, dataCodewords: 194, ecPerBlock: 24, blocks: 2, alignment: [6, 24, 42], remainderBits: 0 },
  { version: 9, dataCodewords: 232, ecPerBlock: 30, blocks: 2, alignment: [6, 26, 46], remainderBits: 0 },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function generatorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = generatorPoly(ecCount);
  const buffer = new Uint8Array(data.length + ecCount);
  buffer.set(data);
  for (let i = 0; i < data.length; i++) {
    const lead = buffer[i];
    if (lead === 0) continue;
    for (let j = 0; j < gen.length; j++) {
      buffer[i + j] ^= gfMul(gen[j], lead);
    }
  }
  return buffer.slice(data.length);
}

function encodeDataBytes(bytes: Uint8Array, spec: VersionSpec): number[] {
  const bits: number[] = [];
  const push = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >> i) & 1);
  };
  push(0b0100, 4); // Byte mode
  push(bytes.length, spec.version <= 9 ? 8 : 16);
  for (const byte of bytes) push(byte, 8);
  const maxBits = spec.dataCodewords * 8;
  const terminator = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < terminator; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const padBytes = [0xec, 0x11];
  let padIndex = 0;
  while (bits.length < maxBits) {
    push(padBytes[padIndex % 2], 8);
    padIndex++;
  }
  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    codewords.push(byte);
  }
  return codewords;
}

function interleaveCodewords(dataCodewords: number[], spec: VersionSpec): number[] {
  const blockSize = dataCodewords.length / spec.blocks;
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  for (let b = 0; b < spec.blocks; b++) {
    const slice = new Uint8Array(dataCodewords.slice(b * blockSize, (b + 1) * blockSize));
    dataBlocks.push(slice);
    ecBlocks.push(rsRemainder(slice, spec.ecPerBlock));
  }
  const output: number[] = [];
  for (let i = 0; i < blockSize; i++) {
    for (let b = 0; b < spec.blocks; b++) output.push(dataBlocks[b][i]);
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (let b = 0; b < spec.blocks; b++) output.push(ecBlocks[b][i]);
  }
  return output;
}

function formatBits(mask: number): number {
  const data = (0b01 << 3) | mask; // ECC L = 01
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function versionBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

function buildMatrix(spec: VersionSpec, finalCodewords: number[], mask: number): { modules: boolean[][]; penalty: number } {
  const size = spec.version * 4 + 17;
  const modules: (boolean | null)[][] = Array.from({ length: size }, () => Array<boolean | null>(size).fill(null));
  const reserved: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));

  const setFixed = (r: number, c: number, dark: boolean) => {
    modules[r][c] = dark;
    reserved[r][c] = true;
  };

  const placeFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = inOuter && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFixed(r, c, dark);
      }
    }
  };

  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    setFixed(6, i, i % 2 === 0);
    setFixed(i, 6, i % 2 === 0);
  }

  const firstAlign = spec.alignment[0];
  const lastAlign = spec.alignment[spec.alignment.length - 1];
  for (const rCenter of spec.alignment) {
    for (const cCenter of spec.alignment) {
      if (
        (rCenter === firstAlign && cCenter === firstAlign) ||
        (rCenter === firstAlign && cCenter === lastAlign) ||
        (rCenter === lastAlign && cCenter === firstAlign)
      ) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
          setFixed(rCenter + dr, cCenter + dc, dark);
        }
      }
    }
  }

  // Reserve format info + dark module
  setFixed(size - 8, 8, true);
  const fmt = formatBits(mask);
  for (let i = 0; i < 15; i++) {
    const bit = ((fmt >> (14 - i)) & 1) === 1;
    if (i < 6) setFixed(8, i, bit);
    else if (i === 6) setFixed(8, 7, bit);
    else if (i === 7) setFixed(8, 8, bit);
    else if (i === 8) setFixed(7, 8, bit);
    else setFixed(14 - i, 8, bit);

    if (i < 7) setFixed(size - 1 - i, 8, bit);
    else setFixed(8, size - 15 + i, bit);
  }

  if (spec.version >= 7) {
    const vbits = versionBits(spec.version);
    for (let i = 0; i < 18; i++) {
      const bit = ((vbits >> i) & 1) === 1;
      const r = Math.floor(i / 3);
      const c = size - 11 + (i % 3);
      setFixed(r, c, bit);
      setFixed(c, r, bit);
    }
  }

  const allBits: number[] = [];
  for (const byte of finalCodewords) {
    for (let b = 7; b >= 0; b--) allBits.push((byte >> b) & 1);
  }
  for (let i = 0; i < spec.remainderBits; i++) allBits.push(0);

  let bitIndex = 0;
  let upward = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      for (const offset of [0, -1]) {
        const c = col + offset;
        if (reserved[row][c]) continue;
        const rawBit = bitIndex < allBits.length ? allBits[bitIndex++] : 0;
        const maskBit = shouldInvert(mask, row, c) ? 1 : 0;
        modules[row][c] = (rawBit ^ maskBit) === 1;
      }
    }
    upward = !upward;
  }

  const grid = modules.map((row) => row.map((cell) => Boolean(cell)));
  return { modules: grid, penalty: penaltyScore(grid) };
}

function shouldInvert(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function penaltyScore(grid: boolean[][]): number {
  const n = grid.length;
  let score = 0;
  for (let r = 0; r < n; r++) {
    let runLen = 1;
    for (let c = 1; c < n; c++) {
      if (grid[r][c] === grid[r][c - 1]) {
        runLen++;
        if (runLen === 5) score += 3;
        else if (runLen > 5) score += 1;
      } else {
        runLen = 1;
      }
    }
  }
  for (let c = 0; c < n; c++) {
    let runLen = 1;
    for (let r = 1; r < n; r++) {
      if (grid[r][c] === grid[r - 1][c]) {
        runLen++;
        if (runLen === 5) score += 3;
        else if (runLen > 5) score += 1;
      } else {
        runLen = 1;
      }
    }
  }
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = grid[r][c];
      if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) score += 3;
    }
  }
  return score;
}

export function encodeQrMatrix(text: string): { size: number; modules: boolean[][]; pathData: string } {
  const bytes = new TextEncoder().encode(text);
  const spec = VERSIONS.find((candidate) => bytes.length + 2 <= candidate.dataCodewords);
  if (!spec) throw new Error("QR payload exceeds supported length");

  const codewords = encodeDataBytes(bytes, spec);
  const interleaved = interleaveCodewords(codewords, spec);

  let best = buildMatrix(spec, interleaved, 0);
  for (let mask = 1; mask < 8; mask++) {
    const candidate = buildMatrix(spec, interleaved, mask);
    if (candidate.penalty < best.penalty) best = candidate;
  }

  const size = best.modules.length;
  const parts: string[] = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (best.modules[r][c]) parts.push(`M${c},${r}h1v1h-1z`);
    }
  }
  return { size, modules: best.modules, pathData: parts.join("") };
}
