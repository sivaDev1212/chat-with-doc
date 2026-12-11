"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import type {
  ChatMessageDto,
  ClosestPassageDto,
  ConversationSummaryDto,
  VerifiedCitationDto
} from "@chat-with-doc/shared";
import { PdfViewerModal, type PdfTarget } from "./PdfViewerModal";

interface ChatPanelProps {
  refreshTrigger: number;
}

export function ChatPanel({ refreshTrigger }: ChatPanelProps) {
  const [conversations, setConversations] = useState<ConversationSummaryDto[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessageDto[]>([]);
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pdfTarget, setPdfTarget] = useState<PdfTarget | null>(null);

  const loadConversations = useCallback(async () => {
    try {
      const res = await fetch("/api/chat/conversations", { credentials: "include" });
      if (!res.ok) return;
      const data = (await res.json()) as { conversations?: ConversationSummaryDto[] };
      setConversations(data.conversations ?? []);
    } catch {
      // ignore transient poll error
    }
  }, []);

  const loadMessages = useCallback(async (convId: string) => {
    try {
      const res = await fetch(`/api/chat/conversations/${convId}/messages`, {
        credentials: "include"
      });
      if (!res.ok) {
        if (res.status === 404) {
          setMessages([]);
          setActiveConversationId(null);
        }
        return;
      }
      const data = (await res.json()) as { messages?: ChatMessageDto[] };
      setMessages(data.messages ?? []);
    } catch {
      // ignore transient error
    }
  }, []);

  useEffect(() => {
    void loadConversations();
  }, [loadConversations, refreshTrigger]);

  useEffect(() => {
    if (activeConversationId) {
      void loadMessages(activeConversationId);
    }
  }, [activeConversationId, loadMessages, refreshTrigger]);

  async function handleAsk(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const trimmed = question.trim();
    if (!trimmed || asking) return;

    setError(null);
    setAsking(true);
    try {
      const res = await fetch("/api/chat/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          conversationId: activeConversationId ?? undefined,
          question: trimmed
        })
      });

      const payload = (await res.json().catch(() => ({}))) as {
        conversationId?: string;
        message?: ChatMessageDto;
        error?: string;
      };

      if (!res.ok || !payload.conversationId || !payload.message) {
        setError(payload.error ?? "Failed to answer question");
        return;
      }

      setQuestion("");
      setActiveConversationId(payload.conversationId);
      await loadConversations();
      await loadMessages(payload.conversationId);
    } catch {
      setError("Network error while verifying answer");
    } finally {
      setAsking(false);
    }
  }

  function openCitation(cit: VerifiedCitationDto) {
    setPdfTarget({
      documentId: cit.documentId,
      documentName: cit.documentName,
      pageNumber: cit.pageNumber,
      quote: cit.quote,
      pageVerified: cit.pageVerified
    });
  }

  function openPassage(passage: ClosestPassageDto) {
    setPdfTarget({
      documentId: passage.documentId,
      documentName: passage.documentName,
      pageNumber: passage.pageNumber,
      quote: passage.excerpt,
      pageVerified: passage.pageVerified
    });
  }

  return (
    <section className="flex h-[75vh] flex-col rounded-xl border border-slate-200 bg-white">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-3">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Ask Your Documents</h2>
          <p className="text-xs text-slate-500">
            Every claim is verified against active documents before appearing here.
          </p>
        </div>

        <div className="flex items-center gap-2">
          {conversations.length > 0 && (
            <select
              aria-label="Select conversation"
              value={activeConversationId ?? ""}
              onChange={(e) => {
                const val = e.target.value;
                setActiveConversationId(val || null);
                if (!val) setMessages([]);
              }}
              className="max-w-[200px] rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-700"
            >
              <option value="">New conversation</option>
              {conversations.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            onClick={() => {
              setActiveConversationId(null);
              setMessages([]);
              setError(null);
            }}
            className="rounded-md border border-slate-300 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            New Chat
          </button>
        </div>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto p-5">
        {messages.length === 0 ? (
          <div className="flex h-full items-center justify-center text-center">
            <p className="max-w-sm text-sm text-slate-500">
              Upload one or more ready documents, then ask a question. Answers include verbatim
              quotes and page links into the source PDF.
            </p>
          </div>
        ) : (
          messages.map((msg) => {
            if (msg.role === "user") {
              return (
                <div key={msg.id} className="flex justify-end">
                  <div className="max-w-[85%] rounded-xl bg-slate-900 px-4 py-2.5 text-sm text-white">
                    {msg.content}
                  </div>
                </div>
              );
            }

            return (
              <div key={msg.id} className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-4">
                {msg.isOutdated && (
                  <div
                    className="rounded-md bg-amber-100 px-3 py-1.5 text-xs font-medium text-amber-900"
                    role="status"
                  >
                    Outdated — this answer cites a superseded document version.
                  </div>
                )}

                {msg.refused ? (
                  <div className="space-y-3">
                    <p className="text-sm font-medium text-slate-900">{msg.content}</p>
                    {msg.closestPassages && msg.closestPassages.length > 0 && (
                      <div className="space-y-2">
                        <p className="text-xs font-medium text-slate-600">
                          Closest passages found:
                        </p>
                        {msg.closestPassages.map((p, idx) => (
                          <div
                            key={`${p.chunkId}-${idx}`}
                            className="rounded-lg border border-slate-200 bg-white p-3 text-xs"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="font-medium text-slate-800">
                                {p.documentName} · p. {p.pageNumber}
                              </span>
                              <div className="flex items-center gap-2">
                                {!p.pageVerified && (
                                  <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] text-amber-800">
                                    unverified page
                                  </span>
                                )}
                                <button
                                  type="button"
                                  onClick={() => openPassage(p)}
                                  className="rounded border border-slate-300 px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                                >
                                  Open p. {p.pageNumber}
                                </button>
                              </div>
                            </div>
                            <p className="mt-1.5 whitespace-pre-wrap text-slate-600">{p.excerpt}</p>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="space-y-3">
                    {(msg.claims ?? []).map((claim, claimIdx) => (
                      <div
                        key={claimIdx}
                        className="rounded-lg border border-slate-200 bg-white p-3"
                      >
                        <p className="text-sm text-slate-900">{claim.text}</p>
                        <div className="mt-2 space-y-1.5">
                          {claim.citations.map((cit, citIdx) => (
                            <div
                              key={`${cit.chunkId}-${citIdx}`}
                              className="rounded border border-slate-100 bg-slate-50 p-2 text-xs"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <button
                                  type="button"
                                  onClick={() => openCitation(cit)}
                                  className="font-medium text-blue-700 hover:underline"
                                >
                                  {cit.documentName} · p. {cit.pageNumber}
                                </button>
                                {!cit.pageVerified && (
                                  <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-medium text-amber-800">
                                    unverified page
                                  </span>
                                )}
                              </div>
                              <p className="mt-1 text-slate-600">
                                &ldquo;{cit.quote}&rdquo;
                              </p>
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {error && (
        <div className="mx-5 mb-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700" role="alert">
          {error}
        </div>
      )}

      <form onSubmit={handleAsk} className="border-t border-slate-200 p-4">
        <div className="flex gap-2">
          <input
            type="text"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            disabled={asking}
            placeholder="Ask a question about your uploaded documents..."
            className="flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-slate-900 focus:outline-none disabled:bg-slate-100"
          />
          <button
            type="submit"
            disabled={asking || question.trim().length === 0}
            className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 disabled:opacity-50"
          >
            {asking ? "Verifying..." : "Ask"}
          </button>
        </div>
      </form>

      {pdfTarget && <PdfViewerModal target={pdfTarget} onClose={() => setPdfTarget(null)} />}
    </section>
  );
}
