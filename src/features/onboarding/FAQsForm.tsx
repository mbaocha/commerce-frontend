'use client';

import React, { useEffect, useRef, useState } from 'react';

type Mode = 'onboarding' | 'settings';

type FAQsFormProps = {
  mode?: Mode;
  businessCategoryId?: string | null;
};

type CustomQA = {
  question: string;
  answer: string;
};

type DocStatus = 'processing' | 'indexed' | 'failed';

type KnowledgeDoc = {
  id: number;
  name: string;
  fileSizeBytes: number;
  status: DocStatus;
  chunkCount: number | null;
  error: string | null;
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function FileIcon() {
  return (
    <svg className="size-5 shrink-0 text-muted-foreground" fill="none" stroke="currentColor" viewBox="0 0 24 24">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
    </svg>
  );
}

function StatusBadge({ status }: { status: DocStatus }) {
  if (status === 'indexed') {
    return <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700">Indexed</span>;
  }
  if (status === 'processing') {
    return <span className="rounded-full bg-blue-50 px-2 py-0.5 text-xs font-medium text-blue-600">Processing…</span>;
  }
  return <span className="rounded-full bg-red-50 px-2 py-0.5 text-xs font-medium text-red-600">Failed</span>;
}

export default function FAQsForm({ mode = 'settings' }: FAQsFormProps) {
  const [documents, setDocuments] = useState<KnowledgeDoc[]>([]);
  const [customQAs, setCustomQAs] = useState<CustomQA[]>([]);
  const [isLoadingData, setIsLoadingData] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    async function load() {
      try {
        const [{ loadFAQAnswers }, { loadDocuments }] = await Promise.all([
          import('@/app/actions/faqs'),
          import('@/app/actions/knowledge'),
        ]);
        const [faqResult, docResult] = await Promise.all([loadFAQAnswers(), loadDocuments()]);

        if (faqResult.success && faqResult.data) {
          const qas = faqResult.data
            .filter((a: any) => !a.faqTemplateId)
            .map((a: any) => ({ question: a.question ?? '', answer: a.answer ?? '' }));
          if (qas.length > 0) setCustomQAs(qas);
        }

        if (docResult.success && docResult.data) {
          setDocuments(
            docResult.data.map((d: any) => ({
              id: d.id,
              name: d.name,
              fileSizeBytes: d.fileSizeBytes,
              status: d.status as DocStatus,
              chunkCount: d.chunkCount ?? null,
              error: d.error ?? null,
            })),
          );
        }
      } catch (e) {
        console.error('[FAQsForm] Failed to load', e);
      } finally {
        setIsLoadingData(false);
      }
    }
    load();
  }, []);

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    if (fileInputRef.current) fileInputRef.current.value = '';
    if (files.length === 0) return;

    setUploadError(null);
    setUploading(true);

    for (const file of files) {
      const formData = new FormData();
      formData.append('file', file);

      try {
        const res = await fetch('/api/knowledge/upload', {
          method: 'POST',
          body: formData,
        });
        const json = await res.json();
        if (json.success && json.data?.document) {
          const d = json.data.document;
          setDocuments(prev => [
            ...prev.filter(x => x.name !== d.name),
            {
              id: d.id,
              name: d.name,
              fileSizeBytes: d.fileSizeBytes,
              status: d.status as DocStatus,
              chunkCount: d.chunkCount ?? null,
              error: d.error ?? null,
            },
          ]);
        } else {
          setUploadError(json.message ?? 'Upload failed');
        }
      } catch {
        setUploadError('Upload failed — please try again');
      }
    }

    setUploading(false);
  };

  const removeDocument = async (doc: KnowledgeDoc) => {
    setDocuments(prev => prev.filter(d => d.id !== doc.id));
    try {
      const { deleteDocument } = await import('@/app/actions/knowledge');
      await deleteDocument(doc.id);
    } catch {
      // Restore on failure
      setDocuments(prev => [...prev, doc]);
    }
  };

  const addQA = () => setCustomQAs(prev => [...prev, { question: '', answer: '' }]);
  const updateQA = (index: number, field: keyof CustomQA, value: string) =>
    setCustomQAs(prev => prev.map((qa, i) => i === index ? { ...qa, [field]: value } : qa));
  const removeQA = (index: number) => setCustomQAs(prev => prev.filter((_, i) => i !== index));

  const saveQAs = async () => {
    if (saveStatus === 'saving') return;
    setSaveStatus('saving');
    try {
      const { saveFAQAnswers } = await import('@/app/actions/faqs');
      const answers = customQAs
        .filter(qa => qa.question.trim() && qa.answer.trim())
        .map((qa, i) => ({
          faqTemplateId: null,
          question: qa.question.trim(),
          answer: qa.answer.trim(),
          category: 'general',
          displayOrder: i,
        }));
      const result = await saveFAQAnswers(answers);
      if (result.success) {
        setSaveStatus('saved');
        setTimeout(() => setSaveStatus('idle'), 2500);
      } else {
        setSaveStatus('error');
        setTimeout(() => setSaveStatus('idle'), 3000);
      }
    } catch {
      setSaveStatus('error');
      setTimeout(() => setSaveStatus('idle'), 3000);
    }
  };

  if (isLoadingData) {
    return <div className="py-10 text-center text-sm text-muted-foreground">Loading knowledge base...</div>;
  }

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-semibold text-foreground">Knowledge Base</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          Everything here is used by your WhatsApp AI agent to answer customer questions.
        </p>
      </div>

      {/* Documents */}
      <div className="rounded-xl border border-border bg-card p-5">
        <div className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h4 className="font-semibold text-foreground">Documents</h4>
            <p className="mt-0.5 text-sm text-muted-foreground">
              Upload price lists, policies, menus — anything customers ask about.
            </p>
          </div>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={uploading}
            className="shrink-0 rounded-md border border-border px-3 py-1.5 text-sm font-medium text-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
          >
            {uploading ? 'Uploading…' : '+ Upload'}
          </button>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept=".pdf,.docx,.txt"
          multiple
          className="hidden"
          onChange={handleFileSelect}
        />

        {uploadError && (
          <p className="mb-3 text-sm text-destructive">{uploadError}</p>
        )}

        {documents.length === 0
          ? (
              <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center">
                <p className="text-sm text-muted-foreground">No documents uploaded yet.</p>
                <p className="mt-1 text-xs text-muted-foreground">Supported formats: PDF, DOCX, TXT · Max 10MB</p>
              </div>
            )
          : (
              <ul className="divide-y divide-border rounded-lg border border-border">
                {documents.map(doc => (
                  <li key={doc.id} className="flex items-center justify-between gap-3 px-4 py-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <FileIcon />
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-foreground">{doc.name}</p>
                        <div className="mt-0.5 flex items-center gap-2">
                          <p className="text-xs text-muted-foreground">{formatBytes(doc.fileSizeBytes)}</p>
                          {doc.status === 'indexed' && doc.chunkCount !== null && (
                            <p className="text-xs text-muted-foreground">· {doc.chunkCount} chunks</p>
                          )}
                          <StatusBadge status={doc.status} />
                        </div>
                        {doc.status === 'failed' && doc.error && (
                          <p className="mt-0.5 text-xs text-destructive">{doc.error}</p>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => removeDocument(doc)}
                      className="shrink-0 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            )}
      </div>

      {/* Quick Answers */}
      <div className="rounded-xl border border-border bg-card p-5">
        <div className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h4 className="font-semibold text-foreground">Quick Answers</h4>
            <p className="mt-0.5 text-sm text-muted-foreground">
              For questions that need a precise, guaranteed response — cancellation terms, payment options, etc.
            </p>
          </div>
          <button
            type="button"
            onClick={addQA}
            className="shrink-0 rounded-md border border-border px-3 py-1.5 text-sm font-medium text-foreground hover:bg-muted"
          >
            + Add
          </button>
        </div>

        {customQAs.length === 0
          ? (
              <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center">
                <p className="text-sm text-muted-foreground">No quick answers yet.</p>
                <button
                  type="button"
                  onClick={addQA}
                  className="mt-2 text-sm font-medium text-primary hover:underline"
                >
                  Add your first one
                </button>
              </div>
            )
          : (
              <div className="overflow-hidden rounded-lg border border-border">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border bg-muted/50">
                      <th className="w-[38%] px-4 py-2.5 text-left text-xs font-medium uppercase tracking-wide text-muted-foreground">Question</th>
                      <th className="px-4 py-2.5 text-left text-xs font-medium uppercase tracking-wide text-muted-foreground">Answer</th>
                      <th className="w-8" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {customQAs.map((qa, i) => (
                      <tr key={i} className="group align-top">
                        <td className="px-3 py-2">
                          <input
                            type="text"
                            placeholder="e.g. Do you offer refunds?"
                            value={qa.question}
                            onChange={e => updateQA(i, 'question', e.target.value)}
                            className="w-full rounded-md border border-transparent bg-transparent px-2 py-1.5 text-sm font-medium text-foreground placeholder:text-muted-foreground/50 hover:border-border focus:border-input focus:outline-none focus:ring-2 focus:ring-ring"
                          />
                        </td>
                        <td className="px-3 py-2">
                          <textarea
                            rows={2}
                            placeholder="e.g. Yes, full refund within 24 hours of booking."
                            value={qa.answer}
                            onChange={e => updateQA(i, 'answer', e.target.value)}
                            className="w-full resize-none rounded-md border border-transparent bg-transparent px-2 py-1.5 text-sm text-foreground placeholder:text-muted-foreground/50 hover:border-border focus:border-input focus:outline-none focus:ring-2 focus:ring-ring"
                          />
                        </td>
                        <td className="pr-3 pt-2.5 text-right">
                          <button
                            type="button"
                            onClick={() => removeQA(i)}
                            className="rounded p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground group-hover:opacity-100"
                            aria-label="Remove row"
                          >
                            <svg className="size-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                            </svg>
                          </button>
                        </td>
                      </tr>
                    ))}
                    <tr>
                      <td colSpan={3} className="px-3 py-2">
                        <button
                          type="button"
                          onClick={addQA}
                          className="text-sm text-muted-foreground hover:text-foreground"
                        >
                          + Add row
                        </button>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            )}

        {customQAs.length > 0 && (
          <div className="mt-4 flex items-center gap-3">
            <button
              type="button"
              onClick={saveQAs}
              disabled={saveStatus === 'saving'}
              className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
            >
              {saveStatus === 'saving' ? 'Saving...' : 'Save Answers'}
            </button>
            {saveStatus === 'saved' && <span className="text-sm text-emerald-600">Saved</span>}
            {saveStatus === 'error' && <span className="text-sm text-destructive">Failed to save</span>}
          </div>
        )}
      </div>
    </div>
  );
}
