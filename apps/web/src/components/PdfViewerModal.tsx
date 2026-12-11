"use client";

export interface PdfTarget {
  documentId: string;
  documentName: string;
  pageNumber: number;
  quote: string;
  pageVerified: boolean;
}

interface PdfViewerModalProps {
  target: PdfTarget;
  onClose: () => void;
}

export function PdfViewerModal({ target, onClose }: PdfViewerModalProps) {
  const fileUrl = `/api/documents/${target.documentId}/file#page=${target.pageNumber}`;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="pdf-viewer-title"
    >
      <div className="flex h-[85vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h3 id="pdf-viewer-title" className="truncate text-sm font-semibold text-slate-900">
                {target.documentName}
              </h3>
              <span className="rounded bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700">
                Page {target.pageNumber}
              </span>
              {!target.pageVerified && (
                <span className="rounded bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">
                  unverified page
                </span>
              )}
            </div>
            <p className="mt-1 truncate text-xs text-slate-600">
              Quote: &ldquo;{target.quote}&rdquo;
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-2 pl-4">
            <a
              href={fileUrl}
              target="_blank"
              rel="noreferrer"
              className="rounded-md border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Open in New Tab
            </a>
            <button
              type="button"
              onClick={onClose}
              className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800"
            >
              Close
            </button>
          </div>
        </div>

        <iframe
          key={`${target.documentId}-${target.pageNumber}`}
          src={fileUrl}
          title={`${target.documentName} page ${target.pageNumber}`}
          className="h-full w-full flex-1 bg-slate-100"
        />
      </div>
    </div>
  );
}
