const fs = require('fs');
const path = require('path');
const { writeFileSafe } = require('./writeGuard');
const { PROJECT_ROOT } = require('./instructions');

const DOCUMENT_TYPES = ['.md', '.txt', '.csv', '.html'];

const cleanPath = value => path.posix.normalize(String(value || '').replace(/\\/g, '/')).replace(/^\.\//, '');

function writeDocument(relPath, content, { clientPath, written, capability }) {
  const file = cleanPath(relPath);
  const inside = path.posix.relative(clientPath, file);
  if (!inside || inside.startsWith('..') || path.posix.isAbsolute(inside)) return { error: `You can only write inside ${clientPath}/.` };
  if (inside.split('/').some(part => part.startsWith('.'))) return { error: 'You cannot write hidden files or folders.' };
  if (!DOCUMENT_TYPES.includes(path.posix.extname(file).toLowerCase())) return { error: `You can only write documents: ${DOCUMENT_TYPES.join(', ')}.` };
  if (!written.has(file) && fs.existsSync(path.join(PROJECT_ROOT, file))) return { error: 'That file already exists and is never changed. Write a new document with another name.' };
  const result = writeFileSafe(file, content, capability, PROJECT_ROOT, { clientPath });
  if (result.success) written.add(file);
  return result;
}

function finishedDocument(relPath, written) {
  const file = cleanPath(relPath);
  const found = written.has(file) ? file : written.size === 1 ? [...written][0] : null;
  if (!found) return null;
  try { return fs.readFileSync(path.join(PROJECT_ROOT, found), 'utf8').trim() ? found : null; } catch { return null; }
}

function missingFacts(text) {
  return [...String(text || '').matchAll(/\[INFORMATION NEEDED:?\s*([^\]]*)\]/gi)].map(match => match[1].trim() || 'a fact').filter((fact, i, all) => all.indexOf(fact) === i);
}

module.exports = { writeDocument, finishedDocument, missingFacts };
