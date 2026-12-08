import type { Alert, Notifier } from '../alerts.js';
export class ConsoleNotifier implements Notifier {
  async send(a: Alert): Promise<void> {
    console.log(`[willow] ${a.kind.toUpperCase()} ${a.severity} ${a.key}: ${a.title}${a.detail ? ` | ${a.detail.replace(/\n/g, ' ')}` : ''}`);
  }
}
