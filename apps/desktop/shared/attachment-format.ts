import { resourceMimeFromBytes } from "@tau/collaboration";

export const markdownExtensions: readonly string[] = ["md", "markdown"];

const documentTypes = [
  "pdf",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "md",
  "txt",
  "html",
] as const;
const imageExtensions = new Set(["jpg", "jpeg", "png", "gif", "webp", "bmp"]);

export function notebookResourceType(fileName: string) {
  const extension = /\.([a-z0-9]+)$/i.exec(fileName.trim())?.[1].toLowerCase() ?? "";
  if (markdownExtensions.includes(extension)) return "md";
  if (imageExtensions.has(extension)) return "image";
  return (
    mediaKindForExtension(extension) ?? documentTypes.find(type => type === extension) ?? "other"
  );
}

/** Notebook 的标题可以带版本号，受管原件的磁盘后缀不代表文档格式。 */
export function notebookFileName(name: string, type?: string) {
  if (!type || !documentTypes.some(extension => extension === type)) return name;
  const title = name.trim().replace(/\.(bin|tmp)$/i, "");
  return notebookResourceType(title) === type ? title : `${title}.${type}`;
}

const audioExtensions = new Set(["mp3", "wav", "m4a", "ogg", "flac", "aac", "wma", "opus", "oga"]);
const videoExtensions = new Set([
  "mp4",
  "webm",
  "mov",
  "avi",
  "mkv",
  "wmv",
  "flv",
  "m4v",
  "ts",
  "ogv",
]);

export function mediaKindForExtension(extension: string) {
  if (audioExtensions.has(extension)) return "audio";
  if (videoExtensions.has(extension)) return "video";
  return null;
}

const families = {
  jpeg: ["jpg", "jpeg"],
  m4a: ["m4a", "mp4"],
  pdf: ["pdf"],
  zip: ["zip", "docx", "xlsx", "pptx", "epub", "odt", "ods", "odp", "pages", "numbers", "key"],
  ole: ["doc", "xls", "ppt", "pps", "pot"],
  wave: ["wav"],
  avi: ["avi"],
  ogg: ["ogg", "opus", "oga", "ogv"],
  flac: ["flac"],
  mp3: ["mp3", "aac"],
  matroska: ["webm", "mkv"],
  mp4: ["mp4", "mov", "m4a", "m4v", "heic"],
  sevenZip: ["7z"],
  rar: ["rar"],
  gzip: ["gz", "tgz"],
  photoshop: ["psd", "psb"],
  asf: ["wma", "wmv"],
  flv: ["flv"],
  transport: ["ts"],
  text: [
    "txt",
    ...markdownExtensions,
    "csv",
    "tsv",
    "json",
    "html",
    "htm",
    "rtf",
    "xml",
    "log",
    "yaml",
    "yml",
    "toml",
    "css",
    "ini",
    "tex",
    "rst",
    "jsonl",
  ],
};

const knownExtensions = new Set([
  ...Object.values(families).flat(),
  ...imageExtensions,
  "avif",
  "svg",
  "ppsx",
  "xlsb",
]);

export function textEncoding(bytes: Uint8Array) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  return "utf-8";
}

export function attachmentImageMime(bytes: Uint8Array) {
  const mime = resourceMimeFromBytes(bytes);
  if (!mime?.startsWith("image/")) return;
  // BM 也可能是普通日志的开头，位图必须有合法的像素偏移和 DIB 头。
  if (mime === "image/bmp") {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const dib = view.getUint32(14, true);
    if (![12, 16, 40, 52, 56, 64, 108, 124].includes(dib) || view.getUint32(10, true) < 14 + dib)
      return;
  }
  return mime;
}

export function isKnownAttachmentExtension(extension: string) {
  return knownExtensions.has(extension);
}

// 文件头只能确定一组候选后缀，例如 ZIP 容器也可能是 Office 文档。
export function matchingExtensions(bytes: Uint8Array): readonly string[] {
  const header = String.fromCharCode(...bytes.subarray(0, 4096));
  if (textEncoding(bytes) !== "utf-8") return families.text;
  const mime = attachmentImageMime(bytes);
  if (mime === "image/jpeg") return families.jpeg;
  if (header.slice(4, 12) === "ftypM4A ") return families.m4a;
  if (mime?.startsWith("image/")) return [mime.slice(6)];
  if (header.startsWith("%PDF-")) return families.pdf;
  if (header.startsWith("PK\x03\x04") || header.startsWith("PK\x05\x06")) return families.zip;
  if (header.startsWith("\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1")) return families.ole;
  if (header.startsWith("8BPS")) return families.photoshop;
  if (header.startsWith("RIFF")) {
    if (header.slice(8, 12) === "WAVE") return families.wave;
    if (header.slice(8, 12) === "AVI ") return families.avi;
  }
  if (header.startsWith("OggS")) return families.ogg;
  if (header.startsWith("fLaC")) return families.flac;
  if (bytes[0] === 0x47 && bytes[188] === 0x47 && bytes[376] === 0x47) return families.transport;
  if (header.startsWith("FLV\x01")) return families.flv;
  if (header.startsWith("\x30\x26\xb2\x75\x8e\x66\xcf\x11")) return families.asf;
  if (
    (header.startsWith("ID3") && bytes.length >= 10 && bytes[3] >= 2 && bytes[3] <= 4) ||
    (bytes.length >= 4 && bytes[0] === 255 && (bytes[1] & 224) === 224 && bytes[1] !== 255)
  )
    return families.mp3;
  if (header.startsWith("\x1a\x45\xdf\xa3")) return families.matroska;
  if (header.slice(4, 8) === "ftyp") return families.mp4;
  if (header.startsWith("7z\xbc\xaf\x27\x1c")) return families.sevenZip;
  if (header.startsWith("Rar!\x1a\x07")) return families.rar;
  if (header.startsWith("\x1f\x8b")) return families.gzip;
  if (header.startsWith("MZ") || header.startsWith("\x7fELF") || header.startsWith("#!")) return [];
  if (!header.includes("\0")) return families.text;
  return [];
}
