import { createStore, del, get, set } from 'idb-keyval';

const store = createStore('artboy-exports', 'state');
const RECEIPT_KEY = 'latest-receipt';
const JOB_KEY = 'active-job';

export interface ExportMember {
  imageId: string;
  filename: string;
  sourceFingerprint: string;
  editFingerprint: string;
  assetFingerprint: string;
  renderFingerprint: string;
  imageFingerprint: string;
}

export interface ExportReceipt {
  id: string;
  completedAt: number;
  filename: string;
  members: ExportMember[];
}

export type ExportJobStatus = 'rendering' | 'packing' | 'handoff' | 'error' | 'cancelled';

export interface ExportJob {
  id: string;
  startedAt: number;
  updatedAt: number;
  status: ExportJobStatus;
  filename: string;
  members: ExportMember[];
  completedFingerprints: string[];
  error?: string;
}

export const loadExportReceipt = () => get<ExportReceipt>(RECEIPT_KEY, store);
export const saveExportReceipt = (receipt: ExportReceipt) => set(RECEIPT_KEY, receipt, store);
export const loadExportJob = () => get<ExportJob>(JOB_KEY, store);
export const saveExportJob = (job: ExportJob) => set(JOB_KEY, job, store);
export const clearExportJob = () => del(JOB_KEY, store);

export function receiptMemberMatches(member: ExportMember, current: ExportMember): boolean {
  return (
    member.imageId === current.imageId &&
    member.filename === current.filename &&
    member.sourceFingerprint === current.sourceFingerprint &&
    member.editFingerprint === current.editFingerprint &&
    member.assetFingerprint === current.assetFingerprint &&
    member.renderFingerprint === current.renderFingerprint &&
    member.imageFingerprint === current.imageFingerprint
  );
}
