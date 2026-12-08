import type { Alert } from '../alerts.js';
import { formatDuration } from '../duration.js';

export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const ICON = { critical: '🔴', warning: '🟠', info: '🔵' } as const;

export function formatAlert(a: Alert): string {
  const icon = a.kind === 'recovered' ? '✅' : ICON[a.severity];
  const head =
    a.kind === 'recovered' ? `${icon} <b>${esc(a.title)}</b>` :
    a.kind === 'reminder' ? `${icon} <b>Still failing: ${esc(a.title)}</b>` :
    a.kind === 'escalated' ? `${icon} <b>Getting worse: ${esc(a.title)}</b>` :
    `${icon} <b>${esc(a.title)}</b>`;
  const lines = [head];
  if (a.detail) lines.push(a.kind === 'event' ? `<pre>${esc(a.detail)}</pre>` : esc(a.detail));
  if (a.host) lines.push(`Host: ${esc(a.host)}`);
  if (a.kind === 'recovered' && a.downFor) lines.push(`Was down for ${formatDuration(a.downFor)}`);
  if (a.kind === 'reminder' && a.downFor) lines.push(`Failing for ${formatDuration(a.downFor)}`);
  if (a.suppressed) lines.push(`(+${a.suppressed} similar since the last alert)`);
  lines.push(`<code>#${a.id} ${esc(a.key)}</code>`);
  return lines.join('\n');
}
