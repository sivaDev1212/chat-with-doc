"use client";

import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import type {
  DocumentPageStatus,
  DocumentSummary,
  UploadConflictResponse
} from "@chat-with-doc/shared";
import { ReplacePromptModal } from "./ReplacePromptModal";

interface PendingConflict {
  file: File;
  conflict: UploadConflictResponse;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function StatusBadge({ status }: { status: DocumentSummary["status"] }) {
  const styles: Record<DocumentSummary["status"], string> = {
    queued: "bg-slate-100 text-slate-700",
    processing: "bg-blue-100 text-blue-800",
    ready: "bg-emerald-100 text-emerald-800",
    failed: "bg-red-100 text-red-800",
    superseded: "bg-amber-100 text-amber-800"
  };

  return (
    <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${styles[status]}`}>
      {status}
    </span>
  );
}

interface DocumentLibraryProps {
  onDocumentsChanged?: () => void;
}

export function DocumentLibrary({ onDocumentsChanged }: DocumentLibraryProps) {
  const [documents, setDocuments] = useState<DocumentSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingConflict, setPendingConflict] = useState<PendingConflict | null>(null);
  const [expandedPages, setExpandedPages] = useState<Record<string, DocumentPageStatus[]>>({});
  const [replaceTargetId, setReplaceTargetId] = useState<string | null>(null);

  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const replaceInputRef = useRef<HTMLInputElement | null>(null);

  const loadDocuments = useCallback(async () => {
    try {
      const res = await fetch("/api/documents", { credentials: "include" });
      if (!res.ok) return;
      const data = (await res.json()) as { documents?: DocumentSummary[] };
      setDocuments(data.documents ?? []);
    } catch {
      // ignore transient polling failure
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDocuments();
  }, [loadDocuments]);

  useEffect(() => {
    const hasActive = documents.some((d) => d.status === "queued" || d.status === "processing");
    if (!hasActive) return;
    const timer = setInterval(() => {
      void loadDocuments();
    }, 2000);
    return () => clearInterval(timer);
  }, [documents, loadDocuments]);

  async function submitUpload(
    file: File,
    opts?: { mode?: "new" | "replace"; replaceDocumentId?: string }
  ) {
    setError(null);
    setUploading(true);
    try {
      const form = new FormData();
      form.append("file", file);
      if (opts?.mode) form.append("mode", opts.mode);
      if (opts?.replaceDocumentId) form.append("replaceDocumentId", opts.replaceDocumentId);

      const res = await fetch("/api/documents", {
        method: "POST",
        credentials: "include",
        body: form
      });

      if (res.status === 409) {
        const conflict = (await res.json()) as UploadConflictResponse;
        setPendingConflict({ file, conflict });
        return;
      }

      if (!res.ok) {
        const payload = (await res.json().catch(() => ({}))) as { error?: string };
        setError(payload.error ?? "Upload failed");
        return;
      }

      setPendingConflict(null);
      await loadDocuments();
      onDocumentsChanged?.();
    } catch {
      setError("Network error during upload");
    } finally {
      setUploading(false);
    }
  }

  async function handleFileSelect(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    await submitUpload(file);
  }

  async function handleReplaceFileSelect(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    const targetId = replaceTargetId;
    e.target.value = "";
    setReplaceTargetId(null);
    if (!file || !targetId) return;

    setError(null);
    setUploading(true);
    try {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch(`/api/documents/${targetId}/replace`, {
        method: "POST",
        credentials: "include",
        body: form
      });
      if (!res.ok) {
        const payload = (await res.json().catch(() => ({}))) as { error?: string };
        setError(payload.error ?? "Replacement upload failed");
        return;
      }
      setExpandedPages((prev) => {
        const next = { ...prev };
        delete next[targetId];
        return next;
      });
      await loadDocuments();
      onDocumentsChanged?.();
    } catch {
      setError("Network error during replacement upload");
    } finally {
      setUploading(false);
    }
  }

  async function handleDelete(documentId: string, filename: string) {
    if (!window.confirm(`Delete "${filename}" and all derived pages, chunks, and answers?`)) {
      return;
    }
    setError(null);
    const res = await fetch(`/api/documents/${documentId}`, {
      method: "DELETE",
      credentials: "include"
    });
    if (!res.ok) {
      const payload = (await res.json().catch(() => ({}))) as { error?: string };
      setError(payload.error ?? "Failed to delete document");
      return;
    }
    setExpandedPages((prev) => {
      const next = { ...prev };
      delete next[documentId];
      return next;
    });
    await loadDocuments();
    onDocumentsChanged?.();
  }

  async function togglePageDetails(documentId: string) {
    if (expandedPages[documentId]) {
      setExpandedPages((prev) => {
        const next = { ...prev };
        delete next[documentId];
        return next;
      });
      return;
    }
    const res = await fetch(`/api/documents/${documentId}`, { credentials: "include" });
    if (!res.ok) return;
    const data = (await res.json()) as { pages?: DocumentPageStatus[] };
    setExpandedPages((prev) => ({
      ...prev,
      [documentId]: data.pages ?? []
    }));
  }

  return (
    <section className="rounded-xl border border-slate-200 bg-white p-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Documents</h2>
          <p className="text-xs text-slate-500">
            PDF, TXT, or Markdown only. Max 15 MB, 50 PDF pages, 20 documents per account.
          </p>
        </div>

        <div>
          <input
            ref={uploadInputRef}
            type="file"
            accept=".pdf,.txt,.md,application/pdf,text/plain,text/markdown"
            onChange={handleFileSelect}
            className="hidden"
          />
          <input
            ref={replaceInputRef}
            type="file"
            accept=".pdf,.txt,.md,application/pdf,text/plain,text/markdown"
            onChange={handleReplaceFileSelect}
            className="hidden"
          />
          <button
            type="button"
            disabled={uploading}
            onClick={() => uploadInputRef.current?.click()}
            className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 disabled:opacity-50"
          >
            {uploading ? "Uploading..." : "Upload Document"}
          </button>
        </div>
      </div>

      {error && (
        <div className="mt-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">
          {error}
        </div>
      )}

      {loading ? (
        <p className="mt-6 text-sm text-slate-500">Loading documents...</p>
      ) : documents.length === 0 ? (
        <p className="mt-6 text-sm text-slate-500">No documents uploaded yet.</p>
      ) : (
        <ul className="mt-6 divide-y divide-slate-200">
          {documents.map((doc) => {
            const pageList = expandedPages[doc.id];
            return (
              <li key={doc.id} className="py-4">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate font-medium text-slate-900">{doc.filename}</span>
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-600">
                        v{doc.latestVersionNumber}
                      </span>
                      <StatusBadge status={doc.status} />
                      {doc.hasUnverifiedPages && (
                        <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-medium text-amber-800">
                          unverified pages
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-xs text-slate-500">
                      {formatBytes(doc.sizeBytes)}
                      {doc.pageCount !== null ? ` · ${doc.pageCount} pages` : ""}
                    </p>
                    {doc.status === "failed" && doc.errorMessage && (
                      <p className="mt-1.5 text-xs text-red-700" role="alert">
                        Failed: {doc.errorMessage}
                      </p>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {doc.status === "ready" && (
                      <button
                        type="button"
                        onClick={() => void togglePageDetails(doc.id)}
                        className="rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                      >
                        {pageList ? "Hide Pages" : "Page Checks"}
                      </button>
                    )}
                    <a
                      href={`/api/documents/${doc.id}/file`}
                      target="_blank"
                      rel="noreferrer"
                      className="rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      Open File
                    </a>
                    <button
                      type="button"
                      disabled={uploading}
                      onClick={() => {
                        setReplaceTargetId(doc.id);
                        replaceInputRef.current?.click();
                      }}
                      className="rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      Replace
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDelete(doc.id, doc.filename)}
                      className="rounded-md border border-red-200 px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-50"
                    >
                      Delete
                    </button>
                  </div>
                </div>

                {pageList && (
                  <div className="mt-3 rounded-lg bg-slate-50 p-3">
                    <p className="text-xs font-medium text-slate-700">Page Verification</p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {pageList.map((p) => (
                        <span
                          key={p.pageNumber}
                          className={`rounded px-2 py-0.5 text-xs ${
                            p.verificationStatus === "verified"
                              ? "bg-emerald-100 text-emerald-800"
                              : "bg-amber-100 text-amber-800"
                          }`}
                        >
                          Page {p.pageNumber}: {p.verificationStatus}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {pendingConflict && (
        <ReplacePromptModal
          matchedFilename={pendingConflict.conflict.match.filename}
          candidateFilename={pendingConflict.file.name}
          submitting={uploading}
          onReplace={() =>
            void submitUpload(pendingConflict.file, {
              mode: "replace",
              replaceDocumentId: pendingConflict.conflict.match.id
            })
          }
          onKeepBoth={() =>
            void submitUpload(pendingConflict.file, {
              mode: "new"
            })
          }
          onCancel={() => setPendingConflict(null)}
        />
      )}
    </section>
  );
}
