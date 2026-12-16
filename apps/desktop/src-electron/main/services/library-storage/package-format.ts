import { parser } from "sax";
import { openPromise, type Entry, type ZipFile } from "yauzl";
import { textEncoding } from "../../../../shared/attachment-format";

const contentTypes = "http://schemas.openxmlformats.org/package/2006/content-types";
const officeParts = new Map([
  ["word/document.xml", ["docx", "wordprocessingml.document"]],
  ["xl/workbook.xml", ["xlsx", "spreadsheetml.sheet"]],
  ["xl/workbook.bin", ["xlsb", "ms-excel.sheet.binary"]],
  ["ppt/presentation.xml", ["pptx", "presentationml.presentation"]],
]);
const packageTypes = new Map([
  ["application/epub+zip", "epub"],
  ["application/vnd.oasis.opendocument.text", "odt"],
  ["application/vnd.oasis.opendocument.spreadsheet", "ods"],
  ["application/vnd.oasis.opendocument.presentation", "odp"],
]);

async function readMetadata(zip: ZipFile, entry: Entry, limit: number) {
  if (entry.uncompressedSize > limit || entry.compressedSize > limit)
    throw new Error("压缩包格式声明过大");
  const stream = await zip.openReadStreamPromise(entry);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw new Error("压缩包格式声明过大");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function officeType(bytes: Buffer, part: string) {
  const format = officeParts.get(part);
  if (!format) return null;
  const [extension, type] = format;
  const declarations: string[] = [];
  const xml = parser(true, { xmlns: true });
  xml.ondoctype = () => {
    throw new Error("Office 类型声明不能包含 DTD");
  };
  xml.onopentag = tag => {
    if (!("local" in tag) || tag.uri !== contentTypes || tag.local !== "Override") return;
    if (tag.attributes.PartName?.value === "/" + part)
      declarations.push(tag.attributes.ContentType?.value ?? "");
  };
  xml.write(new TextDecoder(textEncoding(bytes), { fatal: true }).decode(bytes)).close();
  if (declarations.length !== 1) return null;
  if (
    extension === "pptx" &&
    declarations[0] ===
      "application/vnd.openxmlformats-officedocument.presentationml.slideshow.main+xml"
  )
    return "ppsx";
  if (
    extension === "xlsb" &&
    declarations[0] === "application/vnd.ms-excel.sheet.binary.macroEnabled.main"
  )
    return "xlsb";
  if (declarations[0].includes("macroEnabled")) return "blocked";
  return declarations[0] === `application/vnd.openxmlformats-officedocument.${type}.main+xml`
    ? extension
    : null;
}

/** 只读目录与有界元数据。无法细分的容器不推断为 Office 或电子书。 */
export async function identifyPackage(source: string): Promise<string | null> {
  const zip = await openPromise(source, { lazyEntries: true, autoClose: false });
  try {
    if (zip.entryCount > 100_000) return null;
    let part: string | undefined;
    let manifest: Buffer | undefined;
    let mime: string | undefined;
    let iwork = false;
    let epub = false;
    let odf = false;
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      if (/(^|\/)vbaProject\.bin$/i.test(name)) return "blocked";
      if (officeParts.has(name)) {
        if (part) return "conflict";
        part = name;
      } else if (name === "[Content_Types].xml") {
        if (manifest) return "conflict";
        manifest = await readMetadata(zip, entry, 1024 * 1024);
      } else if (name === "mimetype") {
        if (mime !== undefined) return "conflict";
        mime = (await readMetadata(zip, entry, 512)).toString("utf8").trim();
      } else if (name === "META-INF/container.xml") epub = true;
      else if (name === "content.xml") odf = true;
      else if (name === "Index/Document.iwa") iwork = true;
    }
    const format = packageTypes.get(mime ?? "");
    if (part && (format || iwork)) return "conflict";
    if (part && manifest) return officeType(manifest, part);
    if (format && iwork) return "conflict";
    if (format) return (format === "epub" ? epub : odf) ? format : "conflict";
    return iwork ? "iwork" : null;
  } finally {
    zip.close();
  }
}
