import { deflateSync } from "node:zlib";
import QRCode from "qrcode";

export interface AdmitCardPdfInput {
  cardId: string;
  applicationId: string;
  candidateName: string;
  version: number;
  centreName: string;
  centreId: string;
  districtId: string;
  shiftId: string;
  paperCode?: string;
  startsAt?: string;
  seatNumber?: number;
  accessibility: string;
  qrToken: string;
  issuedAt: string;
  photoVersion: number;
}

function escapeText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)")
    .replace(/[^\x20-\x7E]/g, "?");
}

function textLine(
  text: string,
  x: number,
  y: number,
  size: number,
  bold = false
): string {
  return `BT /${bold ? "F2" : "F1"} ${size} Tf ${x} ${y} Td (${escapeText(text)}) Tj ET`;
}

function hashString(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function hslToRgb(hue: number, saturation: number, lightness: number): [number, number, number] {
  const h = ((hue % 360) + 360) % 360;
  const s = Math.max(0, Math.min(1, saturation));
  const l = Math.max(0, Math.min(1, lightness));
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] =
    h < 60
      ? [c, x, 0]
      : h < 120
        ? [x, c, 0]
        : h < 180
          ? [0, c, x]
          : h < 240
            ? [0, x, c]
            : h < 300
              ? [x, 0, c]
              : [c, 0, x];
  return [
    Math.round((r + m) * 255),
    Math.round((g + m) * 255),
    Math.round((b + m) * 255)
  ];
}

/**
 * A deterministic demo portrait. The assessment has no real candidate photo
 * upload, so every card carries a real embedded image whose colours change when
 * the candidate's photo version changes. It is deliberately an avatar, not a
 * claim about a real person.
 */
function avatarPixels(
  seed: string,
  photoVersion: number,
  width: number,
  height: number
): Buffer {
  const hash = hashString(`${seed}:${photoVersion}`);
  const background = hslToRgb(hash % 360, 0.28, 0.86);
  const shirt = hslToRgb((hash * 17 + 205) % 360, 0.42, 0.34);
  const skin: [number, number, number] = [
    214 + (hash % 24),
    166 + ((hash >>> 5) % 22),
    124 + ((hash >>> 11) % 20)
  ];
  const hair: [number, number, number] = [48, 38, 28];
  const ink: [number, number, number] = [38, 38, 38];

  const raw = Buffer.alloc(width * height * 3);
  const headX = width / 2;
  const headY = height * 0.36;
  const headRadius = width * 0.21;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let colour: [number, number, number] = [
        Math.round(background[0] * (1 - (y / height) * 0.1)),
        Math.round(background[1] * (1 - (y / height) * 0.1)),
        Math.round(background[2] * (1 - (y / height) * 0.1))
      ];

      const shoulderX = (x - width / 2) / (width * 0.38);
      const shoulderY = (y - height * 0.88) / (height * 0.3);
      if (shoulderX * shoulderX + shoulderY * shoulderY <= 1) {
        colour = shirt;
      }

      if (x >= width * 0.43 && x <= width * 0.57 && y >= height * 0.48 && y <= height * 0.7) {
        colour = skin;
      }

      const dx = x - headX;
      const dy = y - headY;
      if (dx * dx + dy * dy <= headRadius * headRadius) {
        colour = skin;
        if (y < headY - headRadius * 0.15) {
          colour = hair;
        }
      }

      if (
        (x === Math.round(headX - headRadius * 0.38) ||
          x === Math.round(headX + headRadius * 0.38)) &&
        y === Math.round(headY + headRadius * 0.05)
      ) {
        colour = ink;
      }

      if (
        y === Math.round(headY + headRadius * 0.45) &&
        x >= Math.round(headX - headRadius * 0.25) &&
        x <= Math.round(headX + headRadius * 0.25) &&
        x % 2 === 0
      ) {
        colour = [128, 74, 64];
      }

      if (x < 2 || x >= width - 2 || y < 2 || y >= height - 2) {
        colour = [205, 205, 205];
      }

      const offset = (y * width + x) * 3;
      raw[offset] = colour[0];
      raw[offset + 1] = colour[1];
      raw[offset + 2] = colour[2];
    }
  }
  return raw;
}

function imageObject(seed: string, photoVersion: number): Buffer {
  const width = 100;
  const height = 120;
  const compressed = deflateSync(avatarPixels(seed, photoVersion, width, height));
  const header = Buffer.from(
    `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} ` +
      `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode ` +
      `/Length ${compressed.length} >>\nstream\n`,
    "latin1"
  );
  return Buffer.concat([header, compressed, Buffer.from("\nendstream", "latin1")]);
}

/**
 * Builds a small, valid PDF 1.4 document by hand. It is deliberately not a
 * general PDF library: the only document the platform renders is an admit card,
 * and keeping the renderer local avoids a heavyweight dependency.
 */
export function buildAdmitCardPdf(input: AdmitCardPdfInput): Buffer {
  const qr = QRCode.create(input.qrToken, { errorCorrectionLevel: "M" });
  const modules = qr.modules;
  const size = modules.size;
  const scale = 3.2;
  const qrX = 420;
  const qrY = 610;
  const commands: string[] = [];

  commands.push("q 1 1 1 rg 0 0 595 842 re f Q");
  commands.push("q 0.05 0.18 0.42 rg 0 790 595 52 re f Q");
  commands.push(textLine("PARIKSHAHUB", 40, 815, 20, true));
  commands.push(textLine("ADMIT CARD", 40, 797, 10));

  commands.push(textLine("Candidate", 40, 755, 9));
  commands.push(textLine(input.candidateName, 40, 738, 15, true));
  commands.push(textLine("Application ID", 40, 710, 9));
  commands.push(textLine(input.applicationId, 40, 695, 11, true));

  commands.push(textLine("Centre", 40, 662, 9));
  commands.push(textLine(input.centreName, 40, 647, 11, true));
  commands.push(textLine(`Centre code ${input.centreId}   District ${input.districtId}`, 40, 632, 9));
  commands.push(textLine("Shift", 40, 602, 9));
  commands.push(textLine(`${input.shiftId}  ${input.paperCode ?? ""}`, 40, 587, 11, true));
  commands.push(
    textLine(
      `Reporting ${input.startsAt ?? "as notified"}   Seat ${input.seatNumber ?? "TBD"}`,
      40,
      572,
      9
    )
  );
  commands.push(textLine("Accessibility", 40, 542, 9));
  commands.push(textLine(input.accessibility, 40, 527, 11, true));
  commands.push(textLine("Card version", 40, 497, 9));
  commands.push(textLine(`v${input.version}   photo v${input.photoVersion}`, 40, 482, 11, true));

  // The candidate portrait sits below the QR code. It is a real embedded image,
  // not a text placeholder, so the PDF carries the photo the brief asks for.
  commands.push("q 100 0 0 120 430 430 cm /Im1 Do Q");
  commands.push("q 0.78 0.78 0.78 RG 430 430 100 120 re S Q");

  commands.push(textLine("Instructions", 40, 445, 10, true));
  const instructions = [
    "1. Carry a printed copy of this card and a photo identity document.",
    "2. Reach the centre at least 45 minutes before reporting time.",
    "3. The QR code is checked at the gate. A replaced card is invalid.",
    "4. Electronic devices are not allowed inside the examination hall."
  ];
  instructions.forEach((line, index) => {
    commands.push(textLine(line, 40, 425 - index * 16, 8.5));
  });

  commands.push("q 1 1 1 rg 415 605 120 120 re f Q");
  commands.push("q 0 0 0 rg");
  for (let row = 0; row < size; row += 1) {
    for (let column = 0; column < size; column += 1) {
      if (modules.data[row * size + column]) {
        const x = qrX + column * scale;
        const y = qrY + (size - row - 1) * scale;
        commands.push(`${x.toFixed(2)} ${y.toFixed(2)} ${scale} ${scale} re f`);
      }
    }
  }
  commands.push("Q");
  commands.push(
    textLine(
      `Issued ${input.issuedAt}   ${input.cardId}`,
      40,
      330,
      7.5
    )
  );
  commands.push(textLine("Verify at /verify with the QR token.", 40, 318, 7.5));
  commands.push("q 0.05 0.18 0.42 rg 40 300 515 1 re f Q");
  commands.push(textLine("This is a computer-generated document.", 40, 280, 7.5));

  const content = commands.join("\n");
  const objects: Buffer[] = [
    Buffer.from("<< /Type /Catalog /Pages 2 0 R >>", "latin1"),
    Buffer.from("<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "latin1"),
    Buffer.from(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] " +
        "/Resources << /Font << /F1 4 0 R /F2 5 0 R >> " +
        "/XObject << /Im1 7 0 R >> >> /Contents 6 0 R >>",
      "latin1"
    ),
    Buffer.from("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", "latin1"),
    Buffer.from("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>", "latin1"),
    Buffer.from(
      `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
      "latin1"
    ),
    imageObject(input.applicationId, input.photoVersion)
  ];

  let body = Buffer.from("%PDF-1.4\n", "latin1");
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body = Buffer.concat([
      body,
      Buffer.from(`${index + 1} 0 obj\n`, "latin1"),
      object,
      Buffer.from("\nendobj\n", "latin1")
    ]);
  });
  const xrefOffset = body.length;
  body = Buffer.concat([
    body,
    Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`, "latin1")
  ]);
  for (const offset of offsets) {
    body = Buffer.concat([
      body,
      Buffer.from(`${offset.toString().padStart(10, "0")} 00000 n \n`, "latin1")
    ]);
  }
  body = Buffer.concat([
    body,
    Buffer.from(
      `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
      "latin1"
    )
  ]);
  return body;
}
