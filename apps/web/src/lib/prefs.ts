/**
 * Per-device chat preferences kept in localStorage. Reads go through try/catch: storage can be unavailable (private
 * windows, blocked site data) and the default then applies.
 */
const READ_RECEIPTS = 'chatforge:readReceipts';

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* the setting lasts for this page only */
  }
}

/** Whether reads are shared with the other members (on by default). Off sends quiet reads. */
export function readReceiptsEnabled(): boolean {
  return read(READ_RECEIPTS) !== 'off';
}
export function setReadReceipts(on: boolean): void {
  write(READ_RECEIPTS, on ? 'on' : 'off');
}
