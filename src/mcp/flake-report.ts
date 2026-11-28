import { join } from 'node:path';
import { readFileBounded } from '../utils/atomic-fs.js';
import { jobFiles } from './paths.js';
import { extractAssumedLines, extractReportNotes, firstFrameGap } from './report-notes.js';

const MAX_FLAKE_REPORT_BYTES = 1024 * 1024;

export function readFlakeReport(dir: string): string {
  let report;
  try { report = readFileBounded(join(dir, jobFiles.report), MAX_FLAKE_REPORT_BYTES); }
  catch { throw Error('report could not be read'); }
  if (report.truncated) throw Error('report is too large to verify');
  return report.bytes.toString('utf8');
}

/** The same declarations require main's decision on the first report and on every repair. */
export function flakeReportBlock(text: string): string | undefined {
  const brief = (reason: string) => reason.replace(/\s+/g, ' ').trim().slice(0, 240);
  const gap = firstFrameGap(text);
  if (gap) return brief(gap);
  const { blockers } = extractReportNotes(text);
  if (blockers.length) return brief(`Blockers: ${blockers[0]}`);
  const { scopeAssumptions } = extractAssumedLines(text);
  if (scopeAssumptions.length) return brief(`scope assumption in report: ${scopeAssumptions[0]}`);
}
