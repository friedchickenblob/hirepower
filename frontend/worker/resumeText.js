import { unzipSync, strFromU8 } from "fflate";
import { extractText } from "unpdf";

const XML_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeXml(text) {
    return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_match, entity) => {
        if (entity[0] !== "#") return XML_ENTITIES[entity.toLowerCase()];
        const code = entity[1].toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
        return String.fromCodePoint(code);
    });
}

function extractDocxText(bytes) {
    let xml;
    try {
        const files = unzipSync(bytes, { filter: (file) => file.name === "word/document.xml" });
        if (!files["word/document.xml"]) return "";
        xml = strFromU8(files["word/document.xml"]);
    } catch {
        return "";
    }

    const lines = [];
    for (const [, paragraph] of xml.matchAll(/<w:p\b[^>]*?(?<!\/)>([\s\S]*?)<\/w:p>/g)) {
        const parts = [...paragraph.matchAll(/<w:t\b[^>]*>([^<]*)<\/w:t>/g)].map(([, text]) => decodeXml(text));
        const line = parts.join("").trim();
        if (line) lines.push(line);
    }
    return lines.join("\n");
}

async function extractPdfText(bytes) {
    try {
        const { text } = await extractText(bytes, { mergePages: false });
        return text.join("\n").trim();
    } catch {
        return "";
    }
}

export async function extractResumeText(bytes, extension) {
    if (extension === "pdf") return extractPdfText(bytes);
    if (extension === "docx") return extractDocxText(bytes);
    return "";
}
