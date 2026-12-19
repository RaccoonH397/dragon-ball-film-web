// chardata.js 的解析与序列化，与本地编辑器保持一致，保证写回字节无损
import vm from 'node:vm';

export const FIELDS = ['img', 'film', 'charname', 'chardetails', 'saga', 'appraise', 'situation', 'feelings'];

export function parseChardata(src) {
  const m = src.match(/const\s+data\s*=\s*(\[[\s\S]*\])\s*;?\s*$/);
  if (!m) throw new Error('chardata.js 里找不到 const data = [...] 结构');
  let data;
  try {
    data = vm.runInNewContext('(' + m[1] + ')', Object.create(null), { timeout: 3000 });
  } catch (e) {
    throw new Error('解析 chardata.js 失败：' + e.message);
  }
  if (!Array.isArray(data)) throw new Error('data 不是数组');
  return data.map(row => {
    const out = {};
    for (const f of FIELDS) out[f] = row[f] == null ? '' : String(row[f]);
    return out;
  });
}

function esc(s) {
  return String(s ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '')
    .replace(/\n/g, '\\n');
}

export function detectStyle(src) {
  return {
    eol: src.includes('\r\n') ? '\r\n' : '\n',
    trailing: /\r?\n\s*$/.test(src),
  };
}

export function serializeChardata(data, eol = '\n', trailing = true) {
  const lines = [];
  data.forEach((item, idx) => {
    lines.push(idx === 0 ? 'const data = [{' : '\t{');
    FIELDS.forEach((f, fi) => {
      const comma = fi < FIELDS.length - 1 ? ',' : '';
      lines.push(`\t\t${f}: '${esc(item[f])}'${comma}`);
    });
    lines.push(idx < data.length - 1 ? '\t},' : '\t}');
  });
  lines.push('];');
  return lines.join(eol) + (trailing ? eol : '');
}
