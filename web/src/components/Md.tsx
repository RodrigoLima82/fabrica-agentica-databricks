import type { ReactNode } from 'react';

/** Markdown mínimo e seguro (sem HTML): títulos, listas, blocos de código, tabelas, **negrito**, `código` e links. */
function inline(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\((https?:\/\/[^)\s]+)\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('**')) out.push(<b key={`${key}-${i++}`}>{tok.slice(2, -2)}</b>);
    else if (tok.startsWith('`')) out.push(<code key={`${key}-${i++}`}>{tok.slice(1, -1)}</code>);
    else {
      const label = tok.slice(1, tok.indexOf(']'));
      out.push(
        <a key={`${key}-${i++}`} href={m[2]} target="_blank" rel="noreferrer">
          {label}
        </a>,
      );
    }
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Md({ text }: { text: string }) {
  const lines = text.split('\n');
  const blocks: ReactNode[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trimStart().startsWith('```')) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith('```')) body.push(lines[i++]);
      blocks.push(<pre key={i} className="md-pre">{body.join('\n')}</pre>);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const rows: string[] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(lines[i++]);
      i--;
      blocks.push(<pre key={i} className="md-pre md-table">{rows.filter((r) => !/^\s*\|[\s:|-]+\|\s*$/.test(r)).join('\n')}</pre>);
      continue;
    }
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      blocks.push(<div key={i} className="md-h">{inline(h[2], `h${i}`)}</div>);
      continue;
    }
    const li = line.match(/^(\s*)([-*•]|\d+\.)\s+(.*)$/);
    if (li) {
      blocks.push(
        <div key={i} className="md-li" style={{ paddingLeft: 10 + Math.min(li[1].length, 8) * 6 }}>
          <span className="md-bullet">{/\d/.test(li[2]) ? li[2] : '•'}</span>
          <span className="md-li-body">{inline(li[3], `l${i}`)}</span>
        </div>,
      );
      continue;
    }
    if (!line.trim()) {
      blocks.push(<div key={i} className="md-gap" />);
      continue;
    }
    blocks.push(<div key={i}>{inline(line, `p${i}`)}</div>);
  }
  return <div className="md">{blocks}</div>;
}
