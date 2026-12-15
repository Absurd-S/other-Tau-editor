import { resourceMimeFromBytes } from "@tau/collaboration";

// 后缀来自业务记录，只允许与文件头相符的常用格式交给系统。
export function matchingExtensions(bytes: Uint8Array): string[] {
  const header = String.fromCharCode(...bytes.subarray(0, 4096));
  const mime = resourceMimeFromBytes(bytes);
  if (mime === "image/jpeg") return ["jpg", "jpeg"];
  if (mime === "audio/mp4") return ["m4a", "mp4"];
  if (mime?.startsWith("image/")) return [mime.slice(6)];
  if (header.startsWith("%PDF-")) return ["pdf"];
  if (header.startsWith("PK\x03\x04"))
    return ["zip", "docx", "xlsx", "pptx", "epub", "odt", "ods", "odp", "pages", "numbers", "key"];
  if (header.startsWith("\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1")) return ["doc", "xls", "ppt"];
  if (header.startsWith("RIFF")) {
    if (header.slice(8, 12) === "WAVE") return ["wav"];
    if (header.slice(8, 12) === "AVI ") return ["avi"];
  }
  if (header.startsWith("OggS")) return ["ogg", "opus", "oga", "ogv"];
  if (header.startsWith("fLaC")) return ["flac"];
  if (header.startsWith("ID3") || (bytes[0] === 255 && (bytes[1] & 224) === 224))
    return ["mp3", "aac"];
  if (header.startsWith("\x1a\x45\xdf\xa3")) return ["webm", "mkv"];
  if (header.slice(4, 8) === "ftyp") return ["mp4", "mov", "m4a", "m4v", "heic"];
  if (header.startsWith("7z\xbc\xaf\x27\x1c")) return ["7z"];
  if (header.startsWith("Rar!\x1a\x07")) return ["rar"];
  if (header.startsWith("MZ") || header.startsWith("\x7fELF") || header.startsWith("#!")) return [];
  if (!header.includes("\0") || header.startsWith("\xff\xfe") || header.startsWith("\xfe\xff"))
    return ["txt", "md", "markdown", "csv", "tsv", "json", "html", "htm", "rtf", "xml"];
  return [];
}
