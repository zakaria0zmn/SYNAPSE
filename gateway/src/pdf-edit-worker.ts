import { PDFDocument, PDFName, EncryptedPDFError } from "pdf-lib";

type Action = { type: "remove"; pages: number[] } |
  { type: "insert"; at: number; input: number; pages: number[] };
const name = (key: string) => PDFName.of(key);
const publish = (data: Uint8Array) => Bun.write(Bun.stdout, data);
const errorCodes = { invalid: 1, index: 2, unsupported: 3, large: 4, empty: 5, encrypted: 6 };
const reject = (code: keyof typeof errorCodes) => publish(Uint8Array.of(errorCodes[code]));
try {
  const plan = JSON.parse(process.argv[2] ?? "") as { lengths: number[]; actions: Action[] };
  const input = new Uint8Array(await Bun.stdin.arrayBuffer());
  const docs: PDFDocument[] = [];
  let cursor = 0;
  for (const length of plan.lengths) {
    const pdf = await PDFDocument.load(input.subarray(cursor, cursor + length), {
      updateMetadata: false, throwOnInvalidObject: true,
    });
    cursor += length;
    if (pdf.getPageCount() > 200) {
      await reject("large");
      process.exit(0);
    }
    if (["AcroForm", "Names", "OpenAction", "AA", "Collection"].some((key) => pdf.catalog.has(name(key))) ||
        pdf.getPages().some((page) => ["Annots", "AA", "PresSteps"].some((key) => page.node.has(name(key))))) {
      await reject("unsupported");
      process.exit(0);
    }
    docs.push(pdf);
  }

  let selection = docs[0]!.getPageIndices().map(page => ({ input: 0, page }));
  for (const action of plan.actions) {
    if (action.type === "remove") {
      if (action.pages.some(page => page >= selection.length)) {
        await reject("index");
        process.exit(0);
      }
      const removing = new Set(action.pages);
      selection = selection.filter((_page, index) => !removing.has(index));
    } else {
      if (action.at > selection.length || action.pages.some(page => page >= docs[action.input]!.getPageCount())) {
        await reject("index");
        process.exit(0);
      }
      selection.splice(action.at, 0, ...action.pages.map(page => ({ input: action.input, page })));
      if (selection.length > 200) {
        await reject("large");
        process.exit(0);
      }
    }
  }
  if (selection.length === 0) {
    await reject("empty");
    process.exit(0);
  }
  const result = await PDFDocument.create({ updateMetadata: false });
  for (const entry of selection) {
    const [page] = await result.copyPages(docs[entry.input]!, [entry.page]);
    result.addPage(page!);
  }
  const payload = await result.save({ addDefaultPage: false, updateFieldAppearances: false, objectsPerTick: 30 });
  if (payload.length > 8 * 1024 * 1024) {
    await reject("large");
    process.exit(0);
  }
  const bytes = new Uint8Array(payload.length + 2);
  bytes[0] = 0;
  bytes[1] = selection.length;
  bytes.set(payload, 2);
  await publish(bytes);
} catch (error) {
  await reject(error instanceof EncryptedPDFError ? "encrypted" : "invalid");
}
