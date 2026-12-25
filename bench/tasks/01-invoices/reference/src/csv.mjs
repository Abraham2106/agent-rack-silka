export function parseCsv(text) {
  const rows = []; let row = [], i = 0;
  while (i < text.length || row.length) {
    let field = '';
    if (text[i] === '"') {
      for (i++; ; i++) {
        if (i >= text.length) throw Error('A quote does not close');
        if (text[i] !== '"') field += text[i];
        else if (text[i + 1] === '"') { field += '"'; i++; } else break;
      }
      i++;
    } else while (i < text.length && text[i] !== ',' && text[i] !== '\n' && !(text[i] === '\r' && text[i + 1] === '\n')) field += text[i++];
    row.push(field);
    if (text[i] === ',') { i++; continue; }
    if (text[i] === '\r' && text[i + 1] === '\n') i++;
    if (i < text.length && text[i] !== '\n') throw Error('Text after a closing quote');
    i++; rows.push(row); row = [];
  }
  return rows;
}
export const toCsv = rows => rows.map(r => r.map(f => /[,"\r\n]|^ | $/.test(f) ? '"' + f.replaceAll('"', '""') + '"' : f).join(',') + '\n').join('');
