"use client";

interface ReplacePromptModalProps {
  matchedFilename: string;
  candidateFilename: string;
  submitting: boolean;
  onReplace: () => void;
  onKeepBoth: () => void;
  onCancel: () => void;
}

export function ReplacePromptModal({
  matchedFilename,
  candidateFilename,
  submitting,
  onReplace,
  onKeepBoth,
  onCancel
}: ReplacePromptModalProps) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="replace-modal-title"
    >
      <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-lg">
        <h3 id="replace-modal-title" className="text-lg font-semibold text-slate-900">
          Is this a new version?
        </h3>
        <p className="mt-2 text-sm text-slate-600">
          You uploaded <span className="font-medium text-slate-900">{candidateFilename}</span>,
          which matches existing document{" "}
          <span className="font-medium text-slate-900">{matchedFilename}</span>.
        </p>
        <p className="mt-2 text-xs text-amber-700 bg-amber-50 rounded-md p-2.5">
          Replacing immediately excludes the old version from search and marks prior answers citing
          it as outdated, even while the new version is processing or if it fails.
        </p>

        <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:justify-end">
          <button
            type="button"
            disabled={submitting}
            onClick={onCancel}
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={onKeepBoth}
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50"
          >
            Keep Both
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={onReplace}
            className="rounded-lg bg-slate-900 px-3 py-2 text-sm font-medium text-white hover:bg-slate-800 disabled:opacity-50"
          >
            {submitting ? "Uploading..." : "Replace Existing"}
          </button>
        </div>
      </div>
    </div>
  );
}
