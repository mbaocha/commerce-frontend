'use client';

import React, { useEffect, useRef, useState } from 'react';

import type { knowledgeDocumentsSchema } from '@/models/Schema';

import KnowledgeMedia from './KnowledgeMedia';

type DocStatus = 'pending' | 'processing' | 'indexed' | 'failed';

type KnowledgeDoc = {
  id: number;
  name: string;
  fileSizeBytes: number;
  status: DocStatus;
  chunkCount: number | null;
  serviceIds: number[] | null;
  comparison: boolean;
  error: string | null;
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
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
  if (status === 'pending') {
    return <span className="text-xs font-medium">Pending classification</span>;
  }
  if (status === 'indexed') {
    return <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700">Indexed</span>;
  }
  if (status === 'processing') {
    return <span className="rounded-full bg-blue-50 px-2 py-0.5 text-xs font-medium text-blue-600">Processing…</span>;
  }
  return <span className="rounded-full bg-red-50 px-2 py-0.5 text-xs font-medium text-red-600">Failed</span>;
}

export default function KnowledgeDocuments() {
  const [documents, setDocuments] = useState<KnowledgeDoc[]>([]);
  const [sources, setSources] = useState<(typeof knowledgeDocumentsSchema.$inferSelect)[]>([]);
  const [isLoadingData, setIsLoadingData] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [deletingIds, setDeletingIds] = useState<number[]>([]);
  const [services, setServices] = useState<{ id: number; name: string }[]>([]);
  const [scope, setScope] = useState('pending');
  const [selected, setSelected] = useState<number[]>([]);
  const [comparison, setComparison] = useState(false);
  const invalid = scope === 'services' && !selected.length;
  const classification = scope === 'services'
    ? { type: 'services', service_ids: selected, comparison: comparison && selected.length > 1 }
    : { type: 'tenant' };
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    async function load() {
      try {
        const { loadDocuments } = await import('@/app/actions/knowledge');
        const docResult = await loadDocuments();
        if (!docResult.success) {
          throw new Error(docResult.error);
        }
        if (docResult.success && docResult.data) {
          setServices(docResult.services ?? []);
          setSources(docResult.data.filter(d => d.mediaRevision));
          setDocuments(
            docResult.data.filter(d => !d.mediaRevision).map(d => ({
              id: d.id,
              name: d.name,
              fileSizeBytes: d.fileSizeBytes,
              status: d.status as DocStatus,
              chunkCount: d.chunkCount ?? null,
              serviceIds: d.serviceIds,
              comparison: d.comparison,
              error: d.error ?? null,
            })),
          );
        }
      } catch {
        setUploadError('Could not load knowledge documents.');
      } finally {
        setIsLoadingData(false);
      }
    }
    load();
  }, []);

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
    if (files.length === 0) {
      return;
    }

    setUploadError(null);
    setUploading(true);

    for (const file of files) {
      const formData = new FormData();
      formData.append('file', file);
      if (scope !== 'pending') {
        formData.append('scope', JSON.stringify(classification));
      }

      try {
        const res = await fetch('/api/knowledge/upload', {
          method: 'POST',
          body: formData,
        });
        const json = await res.json();
        if (json.success && json.data?.document) {
          const d = json.data.document;
          setDocuments(prev => [
            ...prev.filter(x => x.id !== d.id),
            {
              id: d.id,
              name: d.name,
              fileSizeBytes: d.fileSizeBytes,
              status: d.status as DocStatus,
              chunkCount: d.chunkCount ?? null,
              serviceIds: d.serviceIds,
              comparison: d.comparison,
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

  async function classify(doc: KnowledgeDoc) {
    if (invalid || scope === 'pending' || uploading) {
      return;
    }
    setUploading(true);
    setUploadError(null);
    const body = new FormData();
    body.set('operation', 'classify');
    body.set('document_id', String(doc.id));
    body.set('scope', JSON.stringify(classification));
    try {
      const result = await fetch('/api/knowledge/upload', { method: 'POST', body });
      const json = await result.json();
      if (!result.ok || !json.success || json.data?.document?.id !== doc.id) {
        throw new Error('Classification rejected');
      }
      setDocuments(previous => previous.map(item => item.id === doc.id ? json.data.document : item));
    } catch {
      setUploadError('Could not update the document scope. Reload and check your services.');
    } finally {
      setUploading(false);
    }
  }

  const removeDocument = async (doc: KnowledgeDoc) => {
    setDeletingIds(ids => [...ids, doc.id]);
    setUploadError(null);
    try {
      const { deleteDocument } = await import('@/app/actions/knowledge');
      const result = await deleteDocument(doc.id);
      if (!result.success) {
        setUploadError(result.error ?? 'Could not remove document.');
        return;
      }
      setDocuments(prev => prev.filter(d => d.id !== doc.id));
      if (result.warning) {
        setUploadError(result.warning);
      }
    } catch {
      setUploadError('Could not remove document. Reload to check its current status.');
    } finally {
      setDeletingIds(ids => ids.filter(id => id !== doc.id));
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
          Upload supplementary business information to help your AI agent answer customer questions.
        </p>
        <h4 className="mt-3 font-medium text-foreground">Business settings are already connected</h4>
        <p className="mt-1 text-sm text-muted-foreground">
          DialogCart uses your configured services, prices, opening hours, and supported booking policies.
          Update those details in Settings.
        </p>
      </div>

      <KnowledgeMedia sources={sources} services={services} />
      <fieldset disabled={uploading} className="space-y-3 text-sm">
        <legend className="font-semibold">Scope for uploads and classification</legend>
        <label className="flex items-center gap-3">
          Document scope
          <select className="rounded-md border p-2" value={scope} onChange={event => setScope(event.target.value)}>
            <option value="pending">Classify later</option>
            <option value="tenant">Whole business</option>
            {services.length > 0 && <option value="services">Selected services</option>}
          </select>
        </label>
        {scope === 'services' && (
          <>
            {services.map(service => (
              <label key={service.id} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={selected.includes(service.id)}
                  onChange={(event) => {
                    const ids = event.target.checked ? [...selected, service.id] : selected.filter(id => id !== service.id);
                    setSelected(ids);
                    setComparison(false);
                  }}
                />
                {service.name}
              </label>
            ))}
            {selected.length > 1 && (
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={comparison} onChange={event => setComparison(event.target.checked)} />
                This document compares the selected services
              </label>
            )}
          </>
        )}
      </fieldset>
      <div className="rounded-xl border border-border bg-card p-5">
        <div className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h4 className="font-semibold text-foreground">Knowledge Documents</h4>
            <p className="mt-0.5 text-sm text-muted-foreground">
              Upload FAQs, question-and-answer documents, guides, brochures, and other supplementary reference material.
            </p>
          </div>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={uploading || invalid}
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
                        {doc.status === 'indexed' && (
                          <p className="text-xs text-muted-foreground">
                            {doc.serviceIds?.length
                              ? doc.serviceIds.map(id => services.find(service => service.id === id)?.name ?? 'Unavailable service').join(', ')
                              : 'Whole business'}
                            {doc.comparison && ' (comparison)'}
                          </p>
                        )}
                        {(doc.status === 'indexed' || (doc.status === 'pending' && !!doc.chunkCount)) && (
                          <button
                            type="button"
                            disabled={scope === 'pending' || invalid || uploading || deletingIds.includes(doc.id)}
                            className="text-sm underline disabled:opacity-50"
                            onClick={() => void classify(doc)}
                          >
                            Apply scope to
                            {' '}
                            {doc.name}
                          </button>
                        )}
                        <div className="mt-0.5 flex items-center gap-2">
                          <p className="text-xs text-muted-foreground">{formatBytes(doc.fileSizeBytes)}</p>
                          {doc.status === 'indexed' && doc.chunkCount !== null && (
                            <p className="text-xs text-muted-foreground">
                              ·
                              {doc.chunkCount}
                              {' '}
                              chunks
                            </p>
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
                      disabled={deletingIds.includes(doc.id)}
                      className="shrink-0 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      {deletingIds.includes(doc.id) ? 'Removing…' : 'Remove'}
                    </button>
                  </li>
                ))}
              </ul>
            )}
      </div>

    </div>
  );
}
