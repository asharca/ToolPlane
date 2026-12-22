#!/usr/bin/env node
// Extracts the text of one untrusted PDF or Word file, stdin to stdout. Runs as
// a short-lived process so a hostile file cannot exhaust or reach the server.
import { buffer } from "node:stream/consumers";

const [kind, limit] = [process.argv[2], Number(process.argv[3])];

async function pdfText(bytes) {
  const { getDocumentProxy } = await import("unpdf");
  let pdf;
  try {
    pdf = await getDocumentProxy(new Uint8Array(bytes), { verbosity: 0 });
  } catch (error) {
    if (error?.name === "PasswordException") return { problem: "encrypted" };
    throw error;
  }
  let text = "";
  let found = false;
  for (let number = 1; number <= pdf.numPages; number += 1) {
    const page = await pdf.getPage(number);
    const { items } = await page.getTextContent();
    const content = items
      .map((item) => (item.str ?? "") + (item.hasEOL ? "\n" : ""))
      .join("")
      .trim();
    page.cleanup();
    found ||= content !== "";
    text += `[Page ${number}]\n${content}\n\n`;
    if (text.length > limit) break;
  }
  return { text: found ? text.trim() : "" };
}

async function wordText(bytes) {
  const { default: WordExtractor } = await import("word-extractor");
  const document = await new WordExtractor().extract(bytes);
  const raw = { filterUnicode: false };
  return {
    text: [
      document.getHeaders(raw),
      document.getBody(raw),
      document.getTextboxes(raw),
      document.getFootnotes(raw),
      document.getEndnotes(raw),
    ]
      .map((section) => section.trim())
      .filter(Boolean)
      .join("\n\n"),
  };
}

let result;
try {
  const bytes = await buffer(process.stdin);
  const { text, problem } = await (kind === "pdf" ? pdfText : wordText)(bytes);
  if (problem) result = { problem };
  else if (!text) result = { problem: "empty" };
  else result = { text: text.slice(0, limit), truncated: text.length > limit };
} catch {
  result = { problem: "unreadable" };
}
process.stdout.write(JSON.stringify(result));
