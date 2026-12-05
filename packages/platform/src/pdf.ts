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
  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>",
    `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`
  ];

  const header = "%PDF-1.4\n";
  let body = header;
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(body, "latin1"));
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(body, "latin1");
  body += `xref\n0 ${objects.length + 1}\n`;
  body += "0000000000 65535 f \n";
  for (const offset of offsets) {
    body += `${offset.toString().padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n`;
  body += `startxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}
