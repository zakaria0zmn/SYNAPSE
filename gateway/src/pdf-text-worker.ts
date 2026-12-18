import { getDocument } from "unpdf/pdfjs";

const offset = Number(process.argv[2]);
const limit = Number(process.argv[3]);
if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 5) {
  process.exit(2);
}
const data = new Uint8Array(await Bun.stdin.arrayBuffer());
const loading = getDocument({
  data, verbosity: 0, disableFontFace: true, useSystemFonts: false, useWorkerFetch: false,
  enableXfa: false, stopAtErrors: true,
});
try {
  const pdf = await loading.promise;
  const pages: Array<{ page: number; text: string; truncated: boolean }> = [];
  for (let i = offset; i < Math.min(offset + limit, pdf.numPages); i++) {
    const page = await pdf.getPage(i + 1);
    try {
      const { items } = await page.getTextContent();
      let text = "";
      let remaining = 4096;
      let truncated = false;
      for (const part of items) {
        if (!("str" in part)) continue;
        const value = Buffer.from(part.str + (part.hasEOL ? "\n" : " "));
        if (value.length > remaining) {
          text += new TextDecoder().decode(value.subarray(0, remaining), { stream: true });
          truncated = true;
          break;
        }
        text += value.toString("utf8");
        remaining -= value.length;
      }
      pages.push({ page: i + 1, text: text.trim(), truncated });
    } finally {
      page.cleanup();
    }
  }
  console.log(JSON.stringify({ page_count: pdf.numPages, pages }));
} catch (error) {
  console.log(JSON.stringify({ error: error instanceof Error && error.name === "PasswordException"
    ? "pdf_password_required" : "invalid_pdf" }));
} finally {
  await loading.destroy();
}
