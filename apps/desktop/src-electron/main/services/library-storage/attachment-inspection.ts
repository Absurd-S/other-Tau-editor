import { promises as fs } from "node:fs";
import path from "node:path";
import {
  isKnownAttachmentExtension,
  matchingExtensions,
  mediaKindForExtension,
  textEncoding,
} from "../../../../shared/attachment-format";

export async function fileHeader(source: string) {
  const file = await fs.open(source, "r");
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(4096), 0, 4096, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

// 系统可能直接执行这些文件，不能走未知专业格式的确认流程。
const blockedExtensions = new Set(
  [
    "exe com bat cmd msi msp mst scr pif cpl dll sys drv ocx reg inf hta chm hlp",
    "lnk url webloc website scf desktop library-ms search-ms settingcontent-ms appref-ms application",
    "ps1 ps1xml psc1 psd1 psm1 vbs vbe vb js jse wsf wsh wsc sct shb shs jar jnlp",
    "sh bash zsh fish ksh command run appimage py pyw pl rb php",
    "app pkg mpkg dmg workflow action scpt scptd applescript osax terminal tool mobileconfig",
    "appx appxbundle msix msixbundle appinstaller gadget apk ipa",
    "docm dotm xlsm xlam xll xltm pptm ppam ppsm potm",
  ]
    .join(" ")
    .split(" ")
);

function executableHeader(bytes: Buffer) {
  if (bytes.length < 2) return false;
  const start = bytes.toString("latin1", 0, 4);
  if (start.startsWith("MZ") || start.startsWith("#!") || start === "\x7fELF") return true;
  return (
    bytes.length >= 4 &&
    [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xcafebabf].includes(
      bytes.readUInt32BE()
    )
  );
}

export interface AttachmentFormat {
  status: "matched" | "unverified" | "conflict" | "blocked";
  extension: string;
  inferred: boolean;
  encoding?: ReturnType<typeof textEncoding>;
}

export async function inspectAttachment(source: string, name: string): Promise<AttachmentFormat> {
  const ext = path.extname(name).slice(1).toLowerCase();
  const bytes = await fileHeader(source);
  const inferred = !ext || ext === "bin" || ext === "tmp";
  const result = (
    status: AttachmentFormat["status"],
    extension = inferred ? "" : ext
  ): AttachmentFormat => ({ status, extension, inferred });
  if (
    blockedExtensions.has(ext) ||
    (ext && !/^[a-z0-9][a-z0-9_+-]*$/.test(ext)) ||
    executableHeader(bytes)
  )
    return result("blocked");

  const formats = matchingExtensions(bytes);
  if (formats.includes("zip")) {
    const { identifyPackage } = await import("./package-format");
    const kind = await identifyPackage(source).catch(error => {
      console.warn("[attachments] 无法核对压缩包格式", error);
      return null;
    });
    if (kind === "blocked" || kind === "conflict") return result(kind);
    if (kind === "iwork")
      return result(["pages", "numbers", "key"].includes(ext) ? "unverified" : "conflict");
    if (kind) return inferred || ext === kind ? result("matched", kind) : result("conflict");
    if (ext === "zip") return result("matched");
    // 无法核实的专业压缩格式可以提示后交给系统，不能作为已识别文档自动索引。
    return result(
      formats.includes(ext) || !isKnownAttachmentExtension(ext) ? "unverified" : "conflict"
    );
  }

  if (inferred) return formats.length === 1 ? result("matched", formats[0]) : result("unverified");
  if (formats.includes("txt") && (formats.includes(ext) || ext === "svg"))
    return { ...result("matched"), encoding: textEncoding(bytes) };
  if (formats.includes(ext) || (formats.includes("pdf") && ext === "ai")) return result("matched");
  if (isKnownAttachmentExtension(ext) || mediaKindForExtension(ext)) return result("conflict");
  return result(
    !formats.length || formats.includes("txt") || formats.includes("doc")
      ? "unverified"
      : "conflict"
  );
}

export async function checkMediaKind(source: string, kind: "audio" | "video") {
  const bytes = await fileHeader(source);
  const formats = matchingExtensions(bytes);
  if (executableHeader(bytes) || !formats.some(ext => mediaKindForExtension(ext) === kind))
    throw new Error("文件内容与音视频类型不符");
}
