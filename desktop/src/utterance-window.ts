import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import './utterance-window.css';

type Caption = {
  revision: number;
  kind: 'speech' | 'thought';
  caption: string;
  tail: 'left' | 'right' | 'top' | 'bottom';
};

const bubble = document.querySelector<HTMLElement>('.bubble');
const caption = document.querySelector<HTMLElement>('.caption');

async function connect() {
  if (!bubble || !caption) return;
  await listen<Caption | null>('companion://utterance', ({ payload }) => {
    bubble.hidden = true;
    caption.textContent = '';
    if (!payload) return;
    bubble.dataset.kind = payload.kind;
    bubble.dataset.tail = payload.tail;
    caption.textContent = payload.caption;
    bubble.hidden = false;
    const fits = caption.scrollHeight <= 54 && caption.scrollWidth <= caption.clientWidth;
    bubble.hidden = !fits;
    void invoke('utterance_painted', { revision: payload.revision, fits }).catch(() => {
      bubble.hidden = true;
    });
  });
  await invoke('utterance_ready');
}

void connect().catch(() => undefined);
