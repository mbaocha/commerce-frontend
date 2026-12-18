'use client';

import { useState } from 'react';

import type { knowledgeDocumentsSchema } from '@/models/Schema';

type Source = typeof knowledgeDocumentsSchema.$inferSelect;
type Service = { id: number; name: string };
type Props = { sources: Source[]; services: Service[]; serviceId?: number };

export function ServiceVideos({ serviceId }: { serviceId: number }) {
  const [data, setData] = useState<Props>();
  const [status, setStatus] = useState('');

  async function open() {
    setStatus('Loading videos…');
    try {
      const { loadDocuments } = await import('@/app/actions/knowledge');
      const result = await loadDocuments();
      const services = result.services ?? [];
      if (result.success && services.some(s => s.id === serviceId)) {
        setData({ sources: result.data ?? [], services, serviceId });
        return;
      }
    } catch {
      // The surrounding service editor remains available.
    }
    setStatus('Unable to load videos. Check the service and try again.');
  }

  return data
    ? <KnowledgeMedia {...data} />
    : (
        <div>
          <button type="button" className="text-sm underline" onClick={open} disabled={status === 'Loading videos…'}>Manage explanatory videos</button>
          <p role="status">{status}</p>
        </div>
      );
}

const field = 'mt-1 block w-full rounded-md border border-input bg-background p-2';

export default function KnowledgeMedia({ sources, services, serviceId }: Props) {
  const [items, setItems] = useState(() => sources.filter(doc => doc.mediaRevision && (!serviceId
    || (doc.fileType === 'video' && doc.serviceIds?.length === 1 && doc.serviceIds[0] === serviceId))));
  const [kind, setKind] = useState('');
  const [editing, setEditing] = useState<Source>();
  const [scope, setScope] = useState('');
  const [selected, setSelected] = useState<number[]>([]);
  const [comparison, setComparison] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const missing = selected.filter(id => !services.some(service => service.id === id));

  function begin(type: string, doc?: Source) {
    setMessage('');
    setEditing(doc);
    setKind(type);
    setScope(serviceId || doc?.serviceIds?.length ? 'services' : doc ? 'tenant' : '');
    setSelected(serviceId ? [serviceId] : doc?.serviceIds ?? []);
    setComparison(doc?.comparison ?? false);
  }

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !scope || (scope === 'services' && (!selected.length || missing.length))) {
      return;
    }
    const values = new FormData(event.currentTarget);
    const input = event.currentTarget.elements.namedItem('file');
    const file = input instanceof HTMLInputElement ? input.files?.[0] : null;
    const body = new FormData();
    if (file instanceof File && file.size) {
      if (file.size > 900000) {
        setMessage('Choose an image up to 900 KB.');
        return;
      }
      body.set('file', file);
    } else if (!editing && kind === 'image') {
      setMessage('Choose an image.');
      return;
    }
    body.set('operation', 'media');
    body.set('metadata', JSON.stringify({
      kind,
      previous: editing ? { id: editing.id, revision: editing.mediaRevision } : undefined,
      title: values.get('title'),
      description: values.get('description'),
      scope: scope === 'services' ? { type: scope, service_ids: selected, comparison } : { type: scope },
      ...(kind === 'image'
        ? { alt: values.get('alt') }
        : { url: values.get('url'), transcript: String(values.get('transcript') ?? '').trim() || undefined }),
    }));
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/knowledge/upload', { method: 'POST', body });
      if (!response.ok) {
        setMessage(response.status === 422 ? 'Check the fields and use a supported link or image.' : 'Could not publish. Reload to check the current version.');
        return;
      }
      const doc: Source = (await response.json()).data.document;
      setItems(previous => [...previous.filter(item => item.id !== doc.id), doc]);
      setKind('');
      setMessage('Published and indexed.');
    } catch {
      setMessage('Unable to verify publication. Reload to check the current version.');
    } finally {
      setBusy(false);
    }
  }

  async function remove(doc: Source) {
    if (busy || !doc.mediaRevision) {
      return;
    }
    setBusy(true);
    try {
      const { deleteDocument } = await import('@/app/actions/knowledge');
      const result = await deleteDocument(doc.id, doc.mediaRevision);
      if (result.success) {
        setItems(previous => previous.filter(item => item.id !== doc.id));
        setMessage(result.warning ?? 'Source removed.');
        return;
      }
    } catch {
      // Keep the previous item until removal is verified.
    } finally {
      setBusy(false);
    }
    setMessage('Could not verify removal. Reload to check the current version.');
  }

  return (
    <section className="space-y-3 rounded-xl border border-border p-4 text-sm">
      <h4 className="font-semibold">{serviceId ? 'Explanatory videos' : 'Images and videos'}</h4>
      <p>{serviceId ? 'Videos here apply to this saved service. Manage shared videos in Knowledge Base.' : 'Only the title, description and optional video transcript are indexed.'}</p>
      {items.map(doc => (
        <div key={doc.id} className="space-y-1 border-t pt-2">
          <p className="break-words font-medium">{doc.name}</p>
          <p className="text-muted-foreground">
            {doc.fileType === 'video' ? 'Video' : 'Image'}
            {' · '}
            {doc.serviceIds?.length ? doc.serviceIds.map(id => services.find(s => s.id === id)?.name ?? 'Unavailable service').join(', ') : 'Whole business'}
            {doc.comparison && ' (comparison)'}
          </p>
          <div className="flex gap-4">
            <button type="button" disabled={busy || !!kind} className="underline" aria-label={`Edit ${doc.name}`} onClick={() => begin(doc.fileType, doc)}>Edit</button>
            <button type="button" disabled={busy || !!kind} className="underline" aria-label={`Remove ${doc.name}`} onClick={() => remove(doc)}>Remove</button>
          </div>
        </div>
      ))}
      {!kind && (
        <div className="flex gap-4">
          {!serviceId && <button type="button" className="underline" disabled={busy} onClick={() => begin('image')}>Add image</button>}
          <button type="button" className="underline" disabled={busy} onClick={() => begin('video')}>Add video</button>
        </div>
      )}
      {kind && (
        <form onSubmit={save}>
          <fieldset className="space-y-3" disabled={busy}>
            <label className="block">
              Title
              <input className={field} required maxLength={255} name="title" defaultValue={editing?.name} />
            </label>
            <label className="block">
              Description
              <textarea className={field} required maxLength={4000} name="description" defaultValue={editing?.description ?? ''} />
            </label>
            {kind === 'video'
              ? (
                  <>
                    <label className="block">
                      Video URL
                      <input type="url" className={field} required name="url" defaultValue={editing?.fileUrl} />
                    </label>
                    <p>Use a YouTube watch link or a numeric Vimeo link without extra parameters.</p>
                    <label className="block">
                      Transcript (optional)
                      <textarea className={field} name="transcript" maxLength={24000} defaultValue={editing?.transcript ?? ''} />
                    </label>
                  </>
                )
              : (
                  <>
                    <label className="block">
                      {editing ? 'Replacement image (optional)' : 'PNG or JPEG up to 900 KB'}
                      <input type="file" className={field} required={!editing} name="file" accept="image/png,image/jpeg" />
                    </label>
                    <label className="block">
                      Alternative text
                      <input className={field} required name="alt" maxLength={300} defaultValue={editing?.alt ?? ''} />
                    </label>
                  </>
                )}
            {!serviceId && (
              <>
                <label className="block">
                  Media scope
                  <select className={field} required value={scope} onChange={e => setScope(e.target.value)}>
                    <option value="">Choose a scope</option>
                    <option value="tenant">Whole business</option>
                    {(services.length > 0 || selected.length > 0) && <option value="services">Selected services</option>}
                  </select>
                </label>
                {scope === 'services' && (
                  <fieldset className="space-y-2">
                    <legend>Services for this source</legend>
                    {[...services, ...missing.map(id => ({ id, name: 'Unavailable service (clear to update)' }))].map(s => (
                      <label key={s.id} className="flex gap-2">
                        <input
                          type="checkbox"
                          checked={selected.includes(s.id)}
                          onChange={(e) => {
                            setSelected(e.target.checked ? [...selected, s.id] : selected.filter(id => id !== s.id));
                            setComparison(false);
                          }}
                        />
                        {s.name}
                      </label>
                    ))}
                    {selected.length > 1 && (
                      <label>
                        <input type="checkbox" checked={comparison} onChange={e => setComparison(e.target.checked)} />
                        {' '}
                        Compare these services
                      </label>
                    )}
                  </fieldset>
                )}
              </>
            )}
            <div className="flex gap-4">
              <button type="submit" className="rounded-md bg-primary px-3 py-2 text-primary-foreground disabled:opacity-50" disabled={!scope || (scope === 'services' && (!selected.length || !!missing.length))}>{busy ? 'Publishing…' : 'Publish source'}</button>
              <button type="button" onClick={() => begin('')}>Cancel</button>
            </div>
          </fieldset>
        </form>
      )}
      <p role="status">{message}</p>
    </section>
  );
}
