import { useEffect, useRef } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { wsUrl } from '../api.ts';

const BASE_FONT = 13;
const MIN_FONT = 8;

/**
 * Terminal ao vivo de um agente da Fábrica.
 * O tamanho (colunas × linhas) é SEMPRE o do painel tmux, informado pelo servidor;
 * a fonte é que se ajusta para caber. Assim o que o Claude Code desenha nunca embaralha.
 */
export function Terminal({ agentKey }: { agentKey: string }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current!;
    const term = new XTerm({
      fontFamily: '"JetBrains Mono", "SF Mono", Menlo, monospace',
      fontSize: BASE_FONT,
      lineHeight: 1.1,
      cursorBlink: true,
      scrollback: 3000,
      allowProposedApi: true,
      macOptionIsMeta: true,
      theme: {
        background: '#0f1117',
        foreground: '#d7dce5',
        cursor: '#fbb315',
        selectionBackground: '#33415c',
        black: '#1b1f2a',
        brightBlack: '#5b6273',
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);

    // Tamanho de uma célula na fonte base (medido uma vez), usado para pedir tamanho ao tmux
    // e para calcular a fonte que faz o painel real caber.
    let cellW = BASE_FONT * 0.6;
    let cellH = BASE_FONT * 1.1 * 1.17;
    const measure = () => {
      const d = fit.proposeDimensions();
      if (d && d.cols > 0 && d.rows > 0) {
        cellW = el.clientWidth / d.cols;
        cellH = el.clientHeight / d.rows;
      }
    };
    measure();

    let size = { c: term.cols, r: term.rows };
    const fitFont = () => {
      const w = el.clientWidth - 16;
      const h = el.clientHeight - 8;
      if (w <= 0 || h <= 0) return;
      const k = Math.min(1, w / (size.c * cellW), h / (size.r * cellH));
      const font = Math.max(MIN_FONT, Math.floor(BASE_FONT * k * 2) / 2);
      if (term.options.fontSize !== font) term.options.fontSize = font;
    };

    const ws = new WebSocket(wsUrl(`/ws/term/${encodeURIComponent(agentKey)}`));
    ws.binaryType = 'arraybuffer';
    const requestSize = () => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const c = Math.floor((el.clientWidth - 16) / cellW);
      const r = Math.floor((el.clientHeight - 8) / cellH);
      if (c > 0 && r > 0) ws.send(JSON.stringify({ t: 'r', c, r }));
    };
    ws.onopen = () => {
      requestSize();
      term.focus();
    };
    ws.onmessage = (e) => {
      if (typeof e.data === 'string') {
        try {
          const m = JSON.parse(e.data);
          if (m.t === 'size') {
            size = { c: m.c, r: m.r };
            term.resize(m.c, m.r);
            fitFont();
          }
        } catch {
          term.write(e.data);
        }
        return;
      }
      term.write(new Uint8Array(e.data));
    };
    ws.onclose = () => term.write('\r\n\x1b[90m[desconectado]\x1b[0m\r\n');
    const sub = term.onData((d) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'i', d }));
    });

    let timer = 0;
    const ro = new ResizeObserver(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        fitFont();
        requestSize();
      }, 120);
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      window.clearTimeout(timer);
      sub.dispose();
      ws.close();
      term.dispose();
    };
  }, [agentKey]);

  return <div className="term" ref={ref} />;
}
