import { describe, expect, test } from "bun:test";
import { dataCodewords, QrError, qrMatrix, qrPath } from "../web-admin/src/lib/qr";

/** A finder pattern: 7x7 dark ring, 5x5 light ring, 3x3 dark centre. */
function finderAt(matrix: boolean[][], top: number, left: number): boolean {
  for (let y = 0; y < 7; y++) {
    for (let x = 0; x < 7; x++) {
      const edge = y === 0 || y === 6 || x === 0 || x === 6;
      const centre = y >= 2 && y <= 4 && x >= 2 && x <= 4;
      if (matrix[top + y]![left + x] !== (edge || centre)) return false;
    }
  }
  return true;
}

describe("web admin QR encoder", () => {
  test("a short text fits version 1 (21 x 21) with three finder patterns", () => {
    const matrix = qrMatrix("hello");
    expect(matrix.length).toBe(21);
    expect(matrix.every((row) => row.length === 21)).toBe(true);
    expect(finderAt(matrix, 0, 0)).toBe(true);
    expect(finderAt(matrix, 0, 14)).toBe(true);
    expect(finderAt(matrix, 14, 0)).toBe(true);
  });

  test("the matrix grows with the text, one version adds four modules", () => {
    const uri = "otpauth://totp/tgseek:admin?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=tgseek&algorithm=SHA1&digits=6&period=30";
    const size = qrMatrix(uri).length;
    expect(size).toBeGreaterThan(21);
    expect((size - 17) % 4).toBe(0);
    expect(size).toBeLessThanOrEqual(57);
  });

  test("is deterministic", () => {
    expect(qrMatrix("tgseek")).toEqual(qrMatrix("tgseek"));
  });

  test("rejects text that does not fit version 10", () => {
    expect(() => qrMatrix("x".repeat(dataCodewords(10) + 50))).toThrow(QrError);
  });

  test("qrPath draws one path inside the quiet zone", () => {
    const { size, path } = qrPath("hello", 3);
    expect(size).toBe(21 + 6);
    expect(path.startsWith("M")).toBe(true);
    expect(path).not.toContain("<");
  });
});
