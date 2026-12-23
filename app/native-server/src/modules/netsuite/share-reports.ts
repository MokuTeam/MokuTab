/**
 * Reports to the session store that did not get through, kept on disk so that a bridge restart
 * does not lose them (a take whose entry answer was lost is closed only by such a report). They
 * hold ids and answers only: never a cookie value, key or code.
 */
import * as fs from 'fs';
import * as path from 'path';
import { writeConfigAtomic } from '../../config-file-io';
import { dataDir } from '../../data-dir';

export interface UnsentReport {
  take_id: string;
  profile: string;
  host: string;
  grantId: string;
  takeIds: string[];
  erased: string;
  body: Record<string, unknown>;
}

export interface ReportStore {
  load(): UnsentReport[];
  save(list: UnsentReport[]): void;
}

export const SHARE_REPORTS_FILE = 'ns-share-reports.json';

const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/** Only what a report is made of is accepted back from the file. */
function sane(raw: any): UnsentReport | null {
  if (!raw || !text(raw.take_id) || !text(raw.profile) || !text(raw.host) || !text(raw.grantId)) {
    return null;
  }
  if (!Array.isArray(raw.takeIds) || !text(raw.erased)) return null;
  if (!raw.body || typeof raw.body !== 'object' || Array.isArray(raw.body)) return null;
  return {
    take_id: raw.take_id,
    profile: raw.profile,
    host: raw.host,
    grantId: raw.grantId,
    takeIds: raw.takeIds.map(String),
    erased: raw.erased,
    body: raw.body,
  };
}

export function fileReportStore(
  file: () => string = () => path.join(dataDir(), SHARE_REPORTS_FILE),
): ReportStore {
  return {
    load() {
      try {
        const doc = JSON.parse(fs.readFileSync(file(), 'utf8'));
        return (Array.isArray(doc?.reports) ? doc.reports : [])
          .map(sane)
          .filter((r: UnsentReport | null): r is UnsentReport => r !== null);
      } catch {
        return [];
      }
    },
    save(list) {
      try {
        const target = file();
        if (list.length === 0) {
          fs.rmSync(target, { force: true });
          return;
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        writeConfigAtomic(target, JSON.stringify({ reports: list }, null, 2) + '\n');
        fs.chmodSync(fs.realpathSync(target), 0o600);
      } catch (err: any) {
        console.error(`[ns-share] could not save unsent reports: ${err?.code || 'error'}`);
      }
    },
  };
}
