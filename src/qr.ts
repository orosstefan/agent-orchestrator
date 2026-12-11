// A QR code for a short URL, drawn with terminal characters: byte mode, error correction level L,
// versions 1 to 10 (up to 271 bytes). Follows ISO/IEC 18004; the encoder is small enough to own.

// Per version 1..10 at level L: error correction codewords per block, and the blocks' data sizes.
const versions: { ec: number; blocks: number[] }[] = [
  { ec: 7, blocks: [19] },
  { ec: 10, blocks: [34] },
  { ec: 15, blocks: [55] },
  { ec: 20, blocks: [80] },
  { ec: 26, blocks: [108] },
  { ec: 18, blocks: [68, 68] },
  { ec: 20, blocks: [78, 78] },
  { ec: 24, blocks: [97, 97] },
  { ec: 30, blocks: [116, 116] },
  { ec: 18, blocks: [68, 68, 69, 69] },
];
const alignment = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

const multiply = (x: number, y: number) => {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
};

const divisor = (degree: number) => {
  const result = new Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = multiply(result[j]!, root);
      if (j + 1 < degree) result[j]! ^= result[j + 1]!;
    }
    root = multiply(root, 2);
  }
  return result;
};

// The error correction codewords of `data`.
export const remainder = (data: number[], degree: number) => {
  const poly = divisor(degree);
  const result = new Array<number>(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ result.shift()!;
    result.push(0);
    poly.forEach((coefficient, i) => (result[i]! ^= multiply(coefficient, factor)));
  }
  return result;
};

const codewords = (bytes: number[], version: number) => {
  const { ec, blocks } = versions[version - 1]!;
  const capacity = blocks.reduce((sum, size) => sum + size, 0);
  const bits: number[] = [];
  const push = (value: number, count: number) => {
    for (let i = count - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  push(0b0100, 4);
  push(bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) push(byte, 8);
  push(0, Math.min(4, capacity * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    data.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  }
  for (let pad = 0xec; data.length < capacity; pad ^= 0xec ^ 0x11) data.push(pad);
  let offset = 0;
  const split = blocks.map((size) => {
    const block = data.slice(offset, offset + size);
    offset += size;
    return { block, ec: remainder(block, ec) };
  });
  const result: number[] = [];
  for (let i = 0; i < Math.max(...blocks); i++) {
    for (const { block } of split) if (i < block.length) result.push(block[i]!);
  }
  for (let i = 0; i < ec; i++) for (const { ec: check } of split) result.push(check[i]!);
  return result;
};

const masks: ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

// The 15 format bits of level L (01) with a mask.
export const formatBits = (mask: number) => {
  const data = (1 << 3) | mask;
  let rest = data;
  for (let i = 0; i < 10; i++) rest = (rest << 1) ^ ((rest >>> 9) * 0x537);
  return ((data << 10) | rest) ^ 0x5412;
};

const penalty = (modules: boolean[][]) => {
  const size = modules.length;
  let score = 0;
  const lines = [...modules, ...modules.map((_, x) => modules.map((row) => row[x]!))];
  for (const line of lines) {
    let run = 1;
    for (let i = 1; i <= size; i++) {
      if (i < size && line[i] === line[i - 1]) run++;
      else {
        if (run >= 5) score += run - 2;
        run = 1;
      }
    }
    const text = line.map((dark) => (dark ? "1" : "0")).join("");
    for (const pattern of ["10111010000", "00001011101"]) {
      for (let at = text.indexOf(pattern); at >= 0; at = text.indexOf(pattern, at + 1)) score += 40;
    }
  }
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const dark = modules[y]![x];
      if (
        dark === modules[y]![x + 1] &&
        dark === modules[y + 1]![x] &&
        dark === modules[y + 1]![x + 1]
      ) {
        score += 3;
      }
    }
  }
  const dark = modules.flat().filter(Boolean).length;
  score += Math.floor(Math.abs((dark * 20) / (size * size) - 10)) * 10;
  return score;
};

// The code's modules, true for dark. Throws when `text` does not fit version 10.
export const qrModules = (text: string): boolean[][] => {
  const bytes = [...Buffer.from(text, "utf8")];
  const version =
    versions.findIndex(
      ({ blocks }, i) => bytes.length + (i + 1 < 10 ? 2 : 3) <= blocks.reduce((a, b) => a + b, 0),
    ) + 1;
  if (version === 0) throw new Error("The text is too long for a QR code.");
  const size = 17 + 4 * version;
  const modules = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const reserved = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const set = (x: number, y: number, dark: boolean) => {
    modules[y]![x] = dark;
    reserved[y]![x] = true;
  };
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ] as const) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        const distance = Math.max(Math.abs(dx), Math.abs(dy));
        if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, distance !== 2 && distance !== 4);
      }
    }
  }
  const spots = alignment[version - 1]!;
  for (const [i, cy] of spots.entries()) {
    for (const [j, cx] of spots.entries()) {
      const corner =
        (i === 0 && j === 0) ||
        (i === 0 && j === spots.length - 1) ||
        (i === spots.length - 1 && j === 0);
      if (corner) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++)
          set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  }
  const drawFormat = (mask: number) => {
    const bits = formatBits(mask);
    const bit = (i: number) => ((bits >>> i) & 1) !== 0;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6));
    set(8, 8, bit(7));
    set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);
  };
  drawFormat(0);
  if (version >= 7) {
    let rest = version;
    for (let i = 0; i < 12; i++) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25);
    const bits = (version << 12) | rest;
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, dark);
      set(b, a, dark);
    }
  }
  const data = codewords(bytes, version);
  let index = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vertical = 0; vertical < size; vertical++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = ((right + 1) & 2) === 0 ? size - 1 - vertical : vertical;
        if (!reserved[y]![x] && index < data.length * 8) {
          modules[y]![x] = ((data[index >>> 3]! >>> (7 - (index & 7))) & 1) !== 0;
          index++;
        }
      }
    }
  }
  const masked = (mask: number) =>
    modules.map((row, y) =>
      row.map((dark, x) => (reserved[y]![x] ? dark : dark !== masks[mask]!(x, y))),
    );
  let best = { mask: 0, score: Infinity };
  for (let mask = 0; mask < 8; mask++) {
    drawFormat(mask);
    const score = penalty(masked(mask));
    if (score < best.score) best = { mask, score };
  }
  drawFormat(best.mask);
  return masked(best.mask);
};

// The code as lines of text: two module rows per line, dark modules black on a white ground
// whatever the terminal's colors are, with a quiet zone around it.
export const qrText = (text: string) => {
  const modules = qrModules(text);
  const quiet = 2;
  const size = modules.length + quiet * 2;
  const dark = (x: number, y: number) => modules[y - quiet]?.[x - quiet] ?? false;
  const lines: string[] = [];
  for (let y = 0; y < size; y += 2) {
    let line = "";
    for (let x = 0; x < size; x++) {
      line += `\u001b[${dark(x, y) ? 30 : 97};${dark(x, y + 1) ? 40 : 107}m▀`;
    }
    lines.push(`${line}\u001b[0m`);
  }
  return lines;
};
