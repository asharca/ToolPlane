// @vitest-environment jsdom
import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  buildSafeHtmlPreviewBlob,
  parseDocxPreview,
  parseNotebookPreview,
  parsePresentationPreview,
  parseRtfPreview,
  parseSpreadsheetPreview,
  parseStructuredFilePreview,
} from "@/lib/document-preview-parsers";
import { fileVisualMeta, previewType } from "@/lib/file-preview";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(
  entries: Record<string, string | Uint8Array>,
): ArrayBuffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;
  const names = Object.keys(entries);

  for (const name of names) {
    const rawValue = entries[name];
    const uncompressed =
      typeof rawValue === "string"
        ? Buffer.from(rawValue, "utf8")
        : Buffer.from(rawValue);
    const compressed = deflateRawSync(uncompressed);
    const nameBytes = Buffer.from(name, "utf8");
    const checksum = crc32(uncompressed);

    const localHeader = Buffer.alloc(30 + nameBytes.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBytes.copy(localHeader, 30);

    const centralHeader = Buffer.alloc(46 + nameBytes.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    nameBytes.copy(centralHeader, 46);

    localChunks.push(localHeader, compressed);
    centralChunks.push(centralHeader);
    offset += localHeader.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(names.length, 8);
  eocd.writeUInt16LE(names.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  const out = Buffer.concat([...localChunks, centralDir, eocd]);
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
}

describe("multi-format file preview classification and archive exclusion", () => {
  it("supports Office, notebook, HTML, diagrams, media, and structured data while excluding archives", () => {
    expect(previewType("report.docx").kind).toBe("document");
    expect(previewType("notes.odt").kind).toBe("document");
    expect(previewType("memo.rtf").kind).toBe("document");
    expect(previewType("metrics.xlsx").kind).toBe("spreadsheet");
    expect(previewType("budget.ods").kind).toBe("spreadsheet");
    expect(previewType("deck.pptx").kind).toBe("presentation");
    expect(previewType("slides.odp").kind).toBe("presentation");
    expect(previewType("analysis.ipynb").kind).toBe("notebook");
    expect(previewType("dashboard.html").kind).toBe("html");
    expect(previewType("flow.mmd").kind).toBe("diagram");
    expect(previewType("events.jsonl").kind).toBe("structured");
    expect(previewType("invite.ics").kind).toBe("structured");
    expect(previewType("mail.eml").kind).toBe("structured");
    expect(previewType("recording.mp3").kind).toBe("audio");
    expect(previewType("demo.mp4").kind).toBe("video");
    expect(previewType("topology.svg").kind).toBe("image");

    // Archives must remain excluded from inline preview
    expect(previewType("bundle.zip").kind).toBe("archive");
    expect(previewType("backup.tar.gz").kind).toBe("archive");
    expect(previewType("logs.tgz").kind).toBe("archive");
    expect(previewType("release.7z").kind).toBe("archive");
    expect(previewType("legacy.rar").kind).toBe("archive");
    expect(previewType("payload.bin", "application/zip").kind).toBe("archive");

    expect(fileVisualMeta("report.docx").badge).toBe("DOCX");
    expect(fileVisualMeta("metrics.xlsx").category).toBe("sheet");
    expect(fileVisualMeta("bundle.zip").category).toBe("archive");
  });
});

describe("Office & rich format document parsers", () => {
  it("parses .docx headings, styled runs, lists, and tables", async () => {
    const docx = buildZipBuffer({
      "word/styles.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>
        </w:styles>`,
      "word/numbering.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:abstractNum w:abstractNumId="1">
            <w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl>
          </w:abstractNum>
          <w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>
        </w:numbering>`,
      "word/document.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:body>
            <w:p>
              <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
              <w:r><w:t>架构评审报告</w:t></w:r>
            </w:p>
            <w:p>
              <w:r><w:rPr><w:b/></w:rPr><w:t>核心指标：</w:t></w:r>
              <w:r><w:t>P99 降至 28ms</w:t></w:r>
            </w:p>
            <w:p>
              <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
              <w:r><w:t>启用联合覆盖索引</w:t></w:r>
            </w:p>
            <w:tbl>
              <w:tr>
                <w:tc><w:p><w:r><w:t>阶段</w:t></w:r></w:p></w:tc>
                <w:tc><w:p><w:r><w:t>流量比例</w:t></w:r></w:p></w:tc>
              </w:tr>
              <w:tr>
                <w:tc><w:p><w:r><w:t>灰度一</w:t></w:r></w:p></w:tc>
                <w:tc><w:p><w:r><w:t>10%</w:t></w:r></w:p></w:tc>
              </w:tr>
            </w:tbl>
          </w:body>
        </w:document>`,
    });

    const parsed = await parseDocxPreview(docx);
    expect(parsed.blocks[0]).toMatchObject({
      kind: "heading",
      level: 1,
    });
    expect(parsed.plainText).toContain("架构评审报告");
    expect(parsed.plainText).toContain("P99 降至 28ms");
    expect(parsed.blocks.some((b) => b.kind === "list")).toBe(true);
    expect(parsed.blocks.some((b) => b.kind === "table")).toBe(true);
  });

  it("parses multi-sheet .xlsx workbooks with shared strings and sparse cells", async () => {
    const xlsx = buildZipBuffer({
      "xl/workbook.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
                  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
          <sheets>
            <sheet name="概览" sheetId="1" r:id="rId1"/>
            <sheet name="明细" sheetId="2" r:id="rId2"/>
          </sheets>
        </workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
          <Relationship Id="rId2" Target="worksheets/sheet2.xml"/>
        </Relationships>`,
      "xl/sharedStrings.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <si><t>指标</t></si>
          <si><t>数值</t></si>
          <si><t>QPS</t></si>
        </sst>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <sheetData>
            <row r="1">
              <c r="A1" t="s"><v>0</v></c>
              <c r="B1" t="s"><v>1</v></c>
            </row>
            <row r="2">
              <c r="A2" t="s"><v>2</v></c>
              <c r="B2"><v>5420</v></c>
            </row>
          </sheetData>
        </worksheet>`,
      "xl/worksheets/sheet2.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <sheetData>
            <row r="1">
              <c r="A1" t="inlineStr"><is><t>分位</t></is></c>
              <c r="C1"><v>28</v></c>
            </row>
          </sheetData>
        </worksheet>`,
    });

    const workbook = await parseSpreadsheetPreview(xlsx, "metrics.xlsx");
    expect(workbook.sheets).toHaveLength(2);
    expect(workbook.sheets[0].name).toBe("概览");
    expect(workbook.sheets[0].rows).toEqual([
      ["指标", "数值"],
      ["QPS", "5420"],
    ]);
    expect(workbook.sheets[1].name).toBe("明细");
    expect(workbook.sheets[1].rows[0]).toEqual(["分位", "", "28"]);
  });

  it("parses .pptx slide decks with titles, bullets, and speaker notes", async () => {
    const pptx = buildZipBuffer({
      "ppt/slides/slide1.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
               xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
          <p:cSld>
            <p:spTree>
              <p:sp>
                <p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
                <p:txBody><a:p><a:r><a:t>缓存架构升级汇报</a:t></a:r></a:p></p:txBody>
              </p:sp>
              <p:sp>
                <p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
                <p:txBody>
                  <a:p><a:pPr lvl="0"/><a:r><a:t>吞吐量提升 8.4 倍</a:t></a:r></a:p>
                </p:txBody>
              </p:sp>
            </p:spTree>
          </p:cSld>
        </p:sld>`,
      "ppt/slides/_rels/slide1.xml.rels": `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
        </Relationships>`,
      "ppt/notesSlides/notesSlide1.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
                 xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
          <p:cSld>
            <p:spTree>
              <p:sp>
                <p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
                <p:txBody><a:p><a:r><a:t>演讲提示：重点说明 Redis 旁路降级策略。</a:t></a:r></a:p></p:txBody>
              </p:sp>
            </p:spTree>
          </p:cSld>
        </p:notes>`,
    });

    const deck = await parsePresentationPreview(pptx, "review.pptx");
    expect(deck.slides).toHaveLength(1);
    expect(deck.slides[0].title).toBe("缓存架构升级汇报");
    expect(deck.slides[0].notes).toContain("重点说明 Redis 旁路降级策略");
  });

  it("parses Jupyter notebooks, RTF documents, JSONL/ICS structured files, and strips scripts from HTML", async () => {
    const nb = parseNotebookPreview(
      JSON.stringify({
        metadata: { kernelspec: { language: "python" } },
        cells: [
          { cell_type: "markdown", source: ["# Latency Study"] },
          {
            cell_type: "code",
            execution_count: 1,
            source: ["print(28)"],
            outputs: [{ output_type: "stream", text: ["28\n"] }],
          },
        ],
      }),
    );
    expect(nb.language).toBe("python");
    expect(nb.cells).toHaveLength(2);
    expect(nb.cells[1].outputs[0]).toEqual({ kind: "text", text: "28\n" });

    const rtf = parseRtfPreview(
      "{\\rtf1\\ansi{\\b Urgent Memo}\\par All checks passed.}",
    );
    expect(rtf.plainText).toContain("Urgent Memo");
    expect(rtf.plainText).toContain("All checks passed.");

    const jsonl = parseStructuredFilePreview(
      '{"id":1,"service":"orders"}\n{"id":2,"service":"billing"}\n',
      "events.jsonl",
    );
    expect(jsonl?.variant).toBe("table");
    if (jsonl?.variant === "table") {
      expect(jsonl.sheet.rows).toEqual([
        ["id", "service"],
        ["1", "orders"],
        ["2", "billing"],
      ]);
    }

    const ics = parseStructuredFilePreview(
      "BEGIN:VCALENDAR\nBEGIN:VEVENT\nSUMMARY:Architecture Review\nLOCATION:Room 402\nEND:VEVENT\nEND:VCALENDAR",
      "meeting.ics",
    );
    expect(ics?.variant).toBe("cards");

    const blob = buildSafeHtmlPreviewBlob(
      '<html><body><h1 onclick="alert(1)">Report</h1><script>evil()</script><a href="javascript:alert(2)">Bad</a></body></html>',
      false,
    );
    const sanitized = await blob.text();
    expect(sanitized).toContain("<h1>Report</h1>");
    expect(sanitized).not.toContain("<script");
    expect(sanitized).not.toContain("onclick");
    expect(sanitized).not.toContain("javascript:");
  });
});
