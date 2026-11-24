// tests/pdf-text-check.test.mjs: checkPdfText findings on extracted text.
// Pure-function tests; no PDF or extractor needed.

import { pass, fail } from './helpers.mjs';
import { checkPdfText } from '../pdf-text-check.mjs';

console.log('\npdf-text-check: text-layer findings');

function check(label, ok, detail) {
  if (ok) pass(label);
  else fail(`${label}: ${detail}`);
}

const codes = (r) => r.findings.map((f) => `${f.severity}:${f.code}`);
const body = Array.from({ length: 80 }, (_, i) => `word${i}`).join(' ');

let r = checkPdfText('   \n  ');
check('empty text is critical', !r.ok && codes(r).includes('critical:empty_text_layer'), codes(r));

r = checkPdfText(body);
check('normal text passes with no findings', r.ok && r.findings.length === 0 && r.coverage === null, codes(r));

r = checkPdfText(`E X P E R I E N C E\n${body}\nS K I L L S`);
check('letter-spaced headings warn, not fail', r.ok && codes(r).includes('warning:letter_spaced'), codes(r));
check('fragment is quoted', r.findings[0]?.message.includes('"E X P E R I E N C E"'), r.findings[0]?.message);

r = checkPdfText(`  ${body.replace(/ /g, '\n')}  `, body);
check('full coverage across line breaks', r.ok && r.coverage === 1 && r.findings.length === 0, codes(r));

r = checkPdfText(`${body} Café Résumé`, `${body} cafe resume`);
check('accents fold before matching', r.coverage === 1, r.coverage);

const half = body.split(' ').slice(0, 64).join(' ');
r = checkPdfText(half, body);
check('partial loss warns', r.ok && r.coverage === 0.8 && codes(r).includes('warning:source_text_missing'), `${r.coverage} ${codes(r)}`);

const words = body.split(' ');
const reordered = [...words.slice(40), ...words.slice(0, 40)].map((w, i) => (i % 3 ? w : 'x')).join(' ');
r = checkPdfText(reordered, body);
check('most chunks missing is critical', !r.ok && r.coverage < 0.5 && codes(r).includes('critical:source_text_missing'), `${r.coverage} ${codes(r)}`);
