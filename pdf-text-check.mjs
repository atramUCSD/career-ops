#!/usr/bin/env node

/**
 * pdf-text-check.mjs — Check what a text extractor reads from a rendered CV PDF
 * (deterministic, read-only).
 *
 * verify-ats.mjs scores the CV HTML before rendering, so it cannot see what the
 * renderer does to the text: `::before` content placed out of reading order,
 * letter-spacing or small-caps that split a heading into single letters, a font
 * with no Unicode map that extracts as gibberish, a page rasterized to an image
 * (modes/pdf.md names these as the gap). This script extracts the PDF's text
 * layer with pdftotext, as a stand-in for an ATS parser's extraction, and checks
 * the result.
 *
 * Usage:
 *   node pdf-text-check.mjs <cv.pdf>
 *   node pdf-text-check.mjs <cv.pdf> --source <cv.html>   # how much of the HTML survives
 *   node pdf-text-check.mjs <cv.pdf> --json
 *
 * --source takes the HTML the PDF was rendered from. Its visible text is cut
 * into 8-word chunks, and each chunk must appear contiguously in the extracted
 * text. A chunk that does not appear was lost, reordered (a sidebar interleaved
 * with the main column) or mangled (an unmapped font).
 *
 * Exit code: 0 with no critical finding, 1 with one, 2 on a usage error or when
 * no extractor is installed (pdftotext from Poppler or Xpdf; Git for Windows
 * ships one in mingw64/bin).
 */

import { readFileSync } from 'fs';
import { isMainModule } from './lib/is-main-module.mjs';
import { asciiFold } from './lib/ascii-fold.mjs';
import { detectPdfExtractor } from './intake.mjs';
import { htmlToText } from './keyword-match.mjs';

const TEXT_MIN_CHARS = 300;     // the floor verify-ats.mjs applies to the HTML
const CHUNK_WORDS = 8;          // long enough to catch reordering, short enough to localize it
const COVERAGE_CRITICAL = 0.5;  // below this, most of the CV is unreadable to a parser
// Four or more capitals separated by single spaces: "E X P E R I E N C E".
const FRAGMENT_RE = /\b(?:[A-Z] ){3,}[A-Z]\b/g;

/**
 * @param {string} pdfText - text extracted from the PDF
 * @param {string} [sourceText] - visible text of the HTML the PDF came from
 * @returns {{ ok: boolean, findings: {severity: string, code: string, message: string}[], coverage: number|null }}
 */
export function checkPdfText(pdfText, sourceText = '') {
  const findings = [];
  const chars = String(pdfText || '').replace(/\s/g, '').length;
  if (chars < TEXT_MIN_CHARS) {
    findings.push({
      severity: 'critical',
      code: 'empty_text_layer',
      message: `Only ${chars} characters of text (expected >= ${TEXT_MIN_CHARS}). The PDF is likely image-based or rasterized, so a parser reads almost nothing.`,
    });
  }

  const fragments = [...new Set(String(pdfText || '').match(FRAGMENT_RE) || [])];
  if (fragments.length) {
    findings.push({
      severity: 'warning',
      code: 'letter_spaced',
      message: `Text extracts as spaced single letters, not words: ${fragments.slice(0, 5).map((f) => `"${f}"`).join(', ')}. Usually letter-spacing or small-caps in the template.`,
    });
  }

  let coverage = null;
  if (sourceText) {
    const pdf = ` ${asciiFold(pdfText)} `;
    const words = asciiFold(sourceText).split(' ').filter(Boolean);
    const missing = [];
    let total = 0;
    for (let i = 0; i < words.length; i += CHUNK_WORDS) {
      const chunk = words.slice(i, i + CHUNK_WORDS).join(' ');
      total++;
      if (!pdf.includes(` ${chunk} `)) missing.push(chunk);
    }
    coverage = total ? (total - missing.length) / total : 1;
    if (missing.length) {
      findings.push({
        severity: coverage < COVERAGE_CRITICAL ? 'critical' : 'warning',
        code: 'source_text_missing',
        message: `${Math.round(coverage * 100)}% of the source text reads back in order (${missing.length} of ${total} chunks missing). First missing: ${missing.slice(0, 3).map((c) => `"${c}"`).join('; ')}.`,
      });
    }
  }

  return { ok: !findings.some((f) => f.severity === 'critical'), findings, coverage };
}

if (isMainModule(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log([
      'Usage: node pdf-text-check.mjs <cv.pdf> [--source <cv.html>] [--json]',
      '',
      'Reads a rendered CV PDF back the way an ATS parser would.',
      '',
      '  --source <cv.html>   check how much of the source HTML survives extraction',
      '  --json               machine-readable output',
      '  --help, -h           show this help',
    ].join('\n'));
    process.exit(0);
  }
  const json = args.includes('--json');
  const si = args.indexOf('--source');
  const sourcePath = si >= 0 ? args[si + 1] : null;
  const pdfPath = args.find((a, i) => !a.startsWith('--') && (si < 0 || i !== si + 1));
  if (!pdfPath || (si >= 0 && !sourcePath)) {
    console.error('Usage: node pdf-text-check.mjs <cv.pdf> [--source <cv.html>] [--json]');
    process.exit(2);
  }
  const extractor = detectPdfExtractor();
  if (!extractor) {
    console.error('No PDF text extractor found. Install pdftotext (Poppler or Xpdf; Git for Windows ships one in mingw64/bin).');
    process.exit(2);
  }

  const result = checkPdfText(
    extractor.extract(pdfPath),
    // <head> holds the <title>, which the PDF never renders as body text.
    sourcePath ? htmlToText(readFileSync(sourcePath, 'utf-8').replace(/<head[\s\S]*?<\/head>/i, '')) : '',
  );
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const f of result.findings) console.log(`${f.severity === 'critical' ? '✗' : '⚠'} ${f.code}: ${f.message}`);
    if (result.coverage !== null && !result.findings.some((f) => f.code === 'source_text_missing')) {
      console.log('✓ all source text reads back in order');
    }
    console.log(result.ok ? '✓ text layer OK' : '✗ text layer has critical problems');
  }
  process.exit(result.ok ? 0 : 1);
}
